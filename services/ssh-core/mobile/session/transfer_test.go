package session

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/sshconn"
	"dolssh/services/ssh-core/mobile/internal/sshtest"
	"dolssh/services/ssh-core/pkg/coretypes"
)

type progress = coretypes.SFTPTransferProgressPayload

func upload(local, remoteDir, name string) coretypes.SFTPTransferStartPayload {
	return coretypes.SFTPTransferStartPayload{
		Source:             coretypes.TransferEndpointPayload{Kind: "local", Path: filepath.Dir(local)},
		Target:             coretypes.TransferEndpointPayload{Kind: "remote", Path: remoteDir},
		Items:              []coretypes.TransferItemPayload{{Name: name, Path: local}},
		ConflictResolution: "overwrite",
	}
}

func download(remote, localDir string) coretypes.SFTPTransferStartPayload {
	return coretypes.SFTPTransferStartPayload{
		Source:             coretypes.TransferEndpointPayload{Kind: "remote", Path: filepath.Dir(remote)},
		Target:             coretypes.TransferEndpointPayload{Kind: "local", Path: localDir},
		Items:              []coretypes.TransferItemPayload{{Name: filepath.Base(remote), Path: remote}},
		ConflictResolution: "keepBoth",
	}
}

func remoteCopy(source, targetDir, name string) coretypes.SFTPTransferStartPayload {
	return coretypes.SFTPTransferStartPayload{
		Source:             coretypes.TransferEndpointPayload{Kind: "remote", Path: filepath.Dir(source)},
		Target:             coretypes.TransferEndpointPayload{Kind: "remote", Path: targetDir},
		Items:              []coretypes.TransferItemPayload{{Name: name, Path: source}},
		ConflictResolution: "keepBoth",
	}
}

func transfer(t *testing.T, sftp *SFTP, request coretypes.SFTPTransferStartPayload) progress {
	t.Helper()
	result, err := sftp.Transfer("job", request, nil)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// tree is every file and folder under dir, with what the files hold.
func tree(t *testing.T, dir string) map[string]string {
	t.Helper()
	found := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, _ := filepath.Rel(dir, path)
		if entry.IsDir() {
			found[name+"/"] = ""
			return nil
		}
		content, err := os.ReadFile(path)
		found[name] = string(content)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func sameTree(t *testing.T, what, got, want string) {
	t.Helper()
	a, b := tree(t, got), tree(t, want)
	for name, content := range b {
		if other, ok := a[name]; !ok || other != content {
			t.Errorf("%s: %q is missing or differs (%d bytes, want %d)", what, name, len(other), len(content))
		}
	}
	for name := range a {
		if _, ok := b[name]; !ok {
			t.Errorf("%s: %q should not be there", what, name)
		}
	}
}

func seed(t *testing.T, path string, content []byte) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// Everything the app sends or receives has to arrive as it was: over a longer
// file of the same name, empty, larger than any buffer, with a Korean name.
func TestTransferredFilesMatchTheirSource(t *testing.T) {
	sftp, remoteDir := newSFTP(t)
	localDir := t.TempDir()
	files := map[string][]byte{
		"empty.txt":       {},
		"작은 파일.txt":       []byte("내용"),
		"exact.bin":       bytes.Repeat([]byte("0123456789abcdef"), 64<<10), // 1 MiB
		"big.bin":         bytes.Repeat([]byte("dolgate!"), 700<<10),        // 5.5 MiB
		"no-newline":      []byte("x"),
		"quote's;glob*.x": []byte("odd name"),
	}
	for name, content := range files {
		local := seed(t, filepath.Join(localDir, "up", name), content)
		seed(t, filepath.Join(remoteDir, name), bytes.Repeat([]byte("old content, longer. "), 400<<10)) // 8 MiB
		var last progress
		result, err := sftp.Transfer("up-"+name, upload(local, remoteDir, name), func(p progress) {
			if p.BytesCompleted < last.BytesCompleted {
				t.Errorf("%s went back from %d to %d bytes", name, last.BytesCompleted, p.BytesCompleted)
			}
			last = p
		})
		if err != nil || result.Status != "completed" || result.BytesCompleted != int64(len(content)) {
			t.Fatalf("upload %s: %#v, %v", name, result, err)
		}
	}
	sameTree(t, "uploaded", remoteDir, filepath.Join(localDir, "up"))

	for name := range files {
		if result := transfer(t, sftp, download(filepath.Join(remoteDir, name), filepath.Join(localDir, "down"))); result.Status != "completed" {
			t.Fatalf("download %s: %#v", name, result)
		}
	}
	sameTree(t, "downloaded", filepath.Join(localDir, "down"), filepath.Join(localDir, "up"))
}

func TestFoldersKeepTheirShape(t *testing.T) {
	sftp, remoteDir := newSFTP(t)
	source := filepath.Join(remoteDir, "프로젝트")
	seed(t, filepath.Join(source, "README"), []byte("read me"))
	seed(t, filepath.Join(source, "src", "main.go"), []byte("package main"))
	seed(t, filepath.Join(source, "src", "deep", "er", "empty"), nil)
	if err := os.MkdirAll(filepath.Join(source, "빈 폴더"), 0o755); err != nil {
		t.Fatal(err)
	}

	if result := transfer(t, sftp, remoteCopy(source, remoteDir, "프로젝트 copy")); result.Status != "completed" {
		t.Fatalf("copy: %#v", result)
	}
	sameTree(t, "copied", filepath.Join(remoteDir, "프로젝트 copy"), source)

	localDir := t.TempDir()
	if result := transfer(t, sftp, download(source, localDir)); result.Status != "completed" {
		t.Fatalf("download: %#v", result)
	}
	sameTree(t, "downloaded", filepath.Join(localDir, "프로젝트"), source)
}

// A folder of small files makes the engine report far more often than a screen can
// use. The app hears four times a second, always with the file being written.
func TestProgressIsReportedAtAPaceTheAppCanUse(t *testing.T) {
	sftp, remoteDir := newSFTP(t)
	source := filepath.Join(remoteDir, "many")
	for i := range 1500 {
		seed(t, filepath.Join(source, fmt.Sprintf("%04d", i)), []byte("small"))
	}
	started, reports, named := time.Now(), 0, 0
	result, err := sftp.Transfer("job", remoteCopy(source, remoteDir, "many copy"), func(p progress) {
		reports++
		if strings.Contains(p.PartialPath, ".dolgate-partial.") {
			named++
		}
	})
	if err != nil || result.Status != "completed" {
		t.Fatalf("%#v, %v", result, err)
	}
	took := time.Since(started)
	if most := int(took/progressInterval) + 1; reports > most {
		t.Errorf("%d reports in %v, want at most %d", reports, took, most)
	}
	if took > 2*progressInterval && named == 0 {
		t.Errorf("none of %d reports named the file being written", reports)
	}
	sameTree(t, "copied", filepath.Join(remoteDir, "many copy"), source)
}

// The desktop asks before it replaces anything. The phone does not, so a file
// must never take the place of a folder and all that is in it.
func TestUploadDoesNotReplaceAFolder(t *testing.T) {
	sftp, remoteDir := newSFTP(t)
	inside := seed(t, filepath.Join(remoteDir, "backup", "important.txt"), []byte("keep"))
	result := transfer(t, sftp, upload(seed(t, filepath.Join(t.TempDir(), "backup"), []byte("new")), remoteDir, "backup"))
	if result.Status != "failed" || result.ErrorCode != "is_a_directory" {
		t.Errorf("result = %#v", result)
	}
	if content, err := os.ReadFile(inside); err != nil || string(content) != "keep" {
		t.Errorf("the folder's file is now %q, %v", content, err)
	}
}

// waitForBytes starts a transfer in the background and returns once it is under
// way.
func startTransfer(t *testing.T, sftp *SFTP, request coretypes.SFTPTransferStartPayload) <-chan progress {
	t.Helper()
	moving := make(chan struct{})
	ended := make(chan progress, 1)
	go func() {
		started := false
		result, err := sftp.Transfer("job", request, func(p progress) {
			if !started && p.BytesCompleted > 0 {
				started = true
				close(moving)
			}
		})
		if err != nil {
			t.Error(err)
		}
		ended <- result
	}()
	select {
	case <-moving:
	case <-time.After(10 * time.Second):
		t.Fatal("the transfer did not start")
	}
	return ended
}

func wait(t *testing.T, ended <-chan progress) progress {
	t.Helper()
	select {
	case result := <-ended:
		return result
	case <-time.After(10 * time.Second):
		t.Fatal("the transfer did not end")
		return progress{}
	}
}

func sparse(t *testing.T, path string, size int64) string {
	t.Helper()
	seed(t, path, nil)
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
	return path
}

// Cancelling, or closing the tab, leaves the server as it was: the file that was
// there and nothing half-written.
func TestStoppingAnUploadLeavesTheServerAsItWas(t *testing.T) {
	stops := map[string]func(*SFTP){
		"cancel":        func(sftp *SFTP) { sftp.CancelTransfer("job") },
		"close the tab": func(sftp *SFTP) { _ = sftp.Close() },
	}
	for name, stop := range stops {
		t.Run(name, func(t *testing.T) {
			sftp, remoteDir := newSFTP(t)
			original := seed(t, filepath.Join(remoteDir, "big.bin"), []byte("the original"))
			ended := startTransfer(t, sftp, upload(sparse(t, filepath.Join(t.TempDir(), "big.bin"), 1<<30), remoteDir, "big.bin"))
			stop(sftp)
			if result := wait(t, ended); result.Status != "cancelled" || result.PartialPath != "" {
				t.Errorf("result = %#v", result)
			}
			if content, err := os.ReadFile(original); err != nil || string(content) != "the original" {
				t.Errorf("the original is now %d bytes, %v", len(content), err)
			}
			if left := tree(t, remoteDir); len(left) != 2 {
				t.Errorf("left on the server: %v", left)
			}
		})
	}
}

// The app's cancel travels on another thread and can overtake the start.
func TestATransferCancelledBeforeItStartsDoesNothing(t *testing.T) {
	sftp, remoteDir := newSFTP(t)
	sftp.CancelTransfer("job")
	result := transfer(t, sftp, upload(sparse(t, filepath.Join(t.TempDir(), "big.bin"), 1<<30), remoteDir, "big.bin"))
	if result.Status != "cancelled" {
		t.Errorf("result = %#v", result)
	}
	if left := tree(t, remoteDir); len(left) != 1 {
		t.Errorf("left on the server: %v", left)
	}
	// The next one is not affected.
	if result := transfer(t, sftp, upload(seed(t, filepath.Join(t.TempDir(), "a.txt"), []byte("a")), remoteDir, "a.txt")); result.Status != "completed" {
		t.Errorf("the next transfer: %#v", result)
	}
}

// Transfers use the channel the session already has, so a server that allows one
// session per connection still works.
func TestTransfersNeedNoSecondSession(t *testing.T) {
	skipUnlessPosixRemote(t)
	server, err := sshtest.NewServerWithOptions(sshtest.Options{MaxSessions: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	conn, err := dialConn("conn-1", server.Target(), sshconn.DefaultConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	sftp, err := conn.StartSFTP(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.StartSFTP(context.Background()); err == nil {
		t.Fatal("the fixture allowed a second session")
	}
	remoteDir := t.TempDir()
	if result := transfer(t, sftp, upload(seed(t, filepath.Join(t.TempDir(), "a.txt"), []byte("a")), remoteDir, "a.txt")); result.Status != "completed" {
		t.Fatalf("result = %#v", result)
	}
}

// When the network goes, the transfer fails, the original stays, and the app is
// told which half-written file it has to remove the next time it connects.
func TestLosingTheConnectionNamesTheLeftover(t *testing.T) {
	skipUnlessPosixRemote(t)
	server := newTestServer(t)
	conn, err := dialConn("conn-1", server.Target(), sshconn.DefaultConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	sftp, err := conn.StartSFTP(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	remoteDir := t.TempDir()
	original := seed(t, filepath.Join(remoteDir, "big.bin"), []byte("the original"))
	ended := startTransfer(t, sftp, upload(sparse(t, filepath.Join(t.TempDir(), "big.bin"), 1<<30), remoteDir, "big.bin"))
	server.DropConnections()
	result := wait(t, ended)
	if result.Status != "failed" || result.ErrorCode != "connection_lost" {
		t.Errorf("result = %#v", result)
	}
	if _, err := os.Stat(result.PartialPath); err != nil || !strings.HasPrefix(result.PartialPath, remoteDir) {
		t.Errorf("leftover = %q, %v", result.PartialPath, err)
	}
	if content, err := os.ReadFile(original); err != nil || string(content) != "the original" {
		t.Errorf("the original is now %d bytes, %v", len(content), err)
	}
}
