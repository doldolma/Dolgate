package mobile

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Same reason as session.skipUnlessPosixRemote: the fixture's remote is the host
// filesystem, and on Windows that is not the POSIX remote these assertions
// describe.
func skipUnlessPosixRemote(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("SFTP fixture assumes a POSIX remote; the mobile engine ships only for Android and iOS")
	}
}

func newBoundSFTP(t *testing.T) (*SFTPSession, string) {
	t.Helper()
	skipUnlessPosixRemote(t)

	server := newTestServer(t)
	conn := connectTest(t, server, 30, 100)
	sftp, err := conn.StartSFTP()
	if err != nil {
		t.Fatalf("start sftp: %v", err)
	}
	t.Cleanup(func() { _ = sftp.Close() })
	return sftp, t.TempDir()
}

type boundListing struct {
	Path    string `json:"path"`
	Entries []struct {
		Name        string `json:"name"`
		Path        string `json:"path"`
		IsDirectory bool   `json:"isDirectory"`
		Size        int64  `json:"size"`
		Mtime       string `json:"mtime"`
		Kind        string `json:"kind"`
		Permissions string `json:"permissions"`
	} `json:"entries"`
}

// The file browser consumes these records directly, so the JSON keys are the
// contract — same ones the desktop engine sends.
func TestBoundListJSONShape(t *testing.T) {
	sftp, dir := newBoundSFTP(t)

	if err := os.WriteFile(filepath.Join(dir, "note.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}

	raw, err := sftp.ListJSON(dir)
	if err != nil {
		t.Fatalf("list: %v", err)
	}

	var listing boundListing
	if err := json.Unmarshal([]byte(raw), &listing); err != nil {
		t.Fatalf("decode listing: %v", err)
	}
	if listing.Path != dir {
		t.Errorf("path = %q, want %q", listing.Path, dir)
	}
	if len(listing.Entries) != 1 {
		t.Fatalf("expected 1 entry, got %d", len(listing.Entries))
	}

	entry := listing.Entries[0]
	if entry.Name != "note.txt" || entry.Kind != "file" || entry.Size != 5 {
		t.Errorf("entry = %+v", entry)
	}
	if entry.Mtime == "" || entry.Permissions == "" {
		t.Errorf("entry is missing display fields: %+v", entry)
	}
}

// transferRecorder keeps the reports and cancels at the first.
type transferRecorder struct {
	payloads []string
	cancel   func()
}

func (r *transferRecorder) OnTransferProgress(payloadJSON string) {
	r.payloads = append(r.payloads, payloadJSON)
	r.cancel()
}

// The app sends the desktop's transfer request and reads the desktop's payload,
// so the JSON keys are the contract. A failed transfer is an answer, not an error.
func TestBoundTransferJSONShape(t *testing.T) {
	sftp, dir := newBoundSFTP(t)

	local := filepath.Join(t.TempDir(), "upload.bin")
	if err := os.WriteFile(local, []byte("hello"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	request := func(source string) string {
		return `{"source":{"kind":"local","path":"` + filepath.Dir(source) + `"},` +
			`"target":{"kind":"remote","path":"` + dir + `"},` +
			`"items":[{"name":"uploaded.bin","path":"` + source + `","isDirectory":false,"size":5}],` +
			`"conflictResolution":"overwrite","preserveMetadata":{"mtime":false}}`
	}
	type payload struct {
		Status         string `json:"status"`
		BytesCompleted int64  `json:"bytesCompleted"`
		ErrorCode      string `json:"errorCode"`
		Message        string `json:"message"`
	}
	run := func(jobID, source string, listener TransferListener) payload {
		raw, err := sftp.Transfer(jobID, request(source), listener)
		if err != nil {
			t.Fatalf("transfer: %v", err)
		}
		var result payload
		if err := json.Unmarshal([]byte(raw), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		return result
	}

	if result := run("job-1", local, nil); result.Status != "completed" || result.BytesCompleted != 5 {
		t.Errorf("result = %+v", result)
	}
	if content, err := os.ReadFile(filepath.Join(dir, "uploaded.bin")); err != nil || string(content) != "hello" {
		t.Errorf("uploaded %q, %v", content, err)
	}
	// Large enough to still be running when the first report is due.
	big := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(big, nil, 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := os.Truncate(big, 1<<30); err != nil {
		t.Fatalf("seed: %v", err)
	}
	progress := &transferRecorder{cancel: func() { sftp.CancelTransfer("job-big") }}
	if result := run("job-big", big, progress); result.Status != "cancelled" {
		t.Errorf("cancelled transfer gave %+v", result)
	}
	if len(progress.payloads) == 0 {
		t.Error("no progress was reported")
	}
	for _, raw := range progress.payloads {
		var step payload
		if err := json.Unmarshal([]byte(raw), &step); err != nil || step.Status != "running" {
			t.Errorf("progress = %s, %v", raw, err)
		}
	}

	if result := run("job-2", filepath.Join(filepath.Dir(local), "missing"), nil); result.Status != "failed" ||
		result.ErrorCode != "not_found" || result.Message == "" {
		t.Errorf("a missing source gave %+v", result)
	}
	if _, err := sftp.Transfer("job-3", "not json", nil); err == nil {
		t.Error("expected an error for a malformed request")
	}
	// Cancelling a transfer that is not running is not a problem.
	sftp.CancelTransfer("job-1")
}

func TestBoundSFTPMutations(t *testing.T) {
	sftp, dir := newBoundSFTP(t)

	created := filepath.Join(dir, "dir")
	if err := sftp.Mkdir(created); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	renamed := filepath.Join(dir, "dir2")
	if err := sftp.Rename(created, renamed); err != nil {
		t.Fatalf("rename: %v", err)
	}
	if err := sftp.Remove(renamed); err != nil {
		t.Fatalf("remove: %v", err)
	}

	file := filepath.Join(dir, "f.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := sftp.Chmod(file, 0o600); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	info, err := os.Stat(file)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("mode = %o, want 600", info.Mode().Perm())
	}

	raw, err := sftp.StatJSON(file)
	if err != nil {
		t.Fatalf("statJSON: %v", err)
	}
	var entry struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal([]byte(raw), &entry); err != nil {
		t.Fatalf("decode stat: %v", err)
	}
	if entry.Name != "f.txt" || entry.Kind != "file" {
		t.Errorf("stat entry = %+v", entry)
	}
}

func TestBoundChmodRejectsOutOfRangeMode(t *testing.T) {
	sftp, dir := newBoundSFTP(t)

	file := filepath.Join(dir, "f.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := sftp.Chmod(file, -1); err == nil {
		t.Error("expected an error for negative permission bits")
	}
}

// The vault is end-to-end encrypted, so the bound derivation has to produce the
// same KEK as every other implementation. The shared vectors are the authority;
// mobile/vaultkdf checks all of them, and this confirms the bound entry point
// carries the parameters through unchanged.
func TestBoundDeriveArgon2idMatchesSharedVector(t *testing.T) {
	engine := NewEngine()

	salt, err := base64.StdEncoding.DecodeString("srKysrKysrKysrKysrKysg==")
	if err != nil {
		t.Fatalf("decode salt: %v", err)
	}
	const wantKEK = "ckDiwZJZCC9qdDxXY3KwV45D/Sq7/4HG/MX+S0vf0vA="

	got, err := engine.DeriveArgon2idKey(
		[]byte("correct horse battery staple"),
		salt,
		8192, 3, 1, 32,
	)
	if err != nil {
		t.Fatalf("derive: %v", err)
	}
	if base64.StdEncoding.EncodeToString(got) != wantKEK {
		t.Errorf("KEK = %s, want %s", base64.StdEncoding.EncodeToString(got), wantKEK)
	}
}

func TestBoundDeriveArgon2idRejectsBadInput(t *testing.T) {
	engine := NewEngine()
	salt := []byte("0123456789abcdef")

	if _, err := engine.DeriveArgon2idKey(nil, salt, 8192, 3, 1, 32); err == nil {
		t.Error("expected an error for an empty passphrase")
	}
	if _, err := engine.DeriveArgon2idKey([]byte("p"), []byte("short"), 8192, 3, 1, 32); err == nil {
		t.Error("expected an error for a short salt")
	}
	if _, err := engine.DeriveArgon2idKey([]byte("p"), salt, 1, 3, 1, 32); err == nil {
		t.Error("expected an error for out-of-range memory")
	}
}

func TestBoundSFTPCloseBlocksFurtherUse(t *testing.T) {
	sftp, dir := newBoundSFTP(t)

	if err := sftp.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if _, err := sftp.ListJSON(dir); err == nil {
		t.Error("expected an error listing after close")
	}
}
