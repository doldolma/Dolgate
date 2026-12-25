package session

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/sshconn"
)

// The SFTP fixture serves the host filesystem as if it were the remote, so on
// Windows these assertions end up describing Windows rather than the Unix host
// an SFTP tab actually talks to: chmod only moves the read-only bit, and paths
// come back with backslashes where the protocol uses '/'. The engine is built
// for Android and iOS only, so there is nothing here Windows needs to prove.
func skipUnlessPosixRemote(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("SFTP fixture assumes a POSIX remote; the mobile engine ships only for Android and iOS")
	}
}

// The fixture's SFTP server serves the host filesystem, so these tests operate
// inside a temp directory and assert against real protocol responses.
func newSFTP(t *testing.T) (*SFTP, string) {
	t.Helper()
	skipUnlessPosixRemote(t)

	server := newTestServer(t)
	conn, err := dialConn("conn-1", server.Target(), sshconn.DefaultConfig)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	sftp, err := conn.StartSFTP(context.Background())
	if err != nil {
		t.Fatalf("start sftp: %v", err)
	}
	t.Cleanup(func() { _ = sftp.Close() })

	return sftp, t.TempDir()
}

// 앱은 SFTP 를 "." 으로 열고 돌려받은 Path 를 현재 경로로 쓴다. 그게 상대 경로로 남으면
// 홈에서 상위로 올라갈 수 없다(앱의 상위 버튼이 "." 을 최상단으로 취급한다).
func TestSFTPListResolvesRelativePathToAbsolute(t *testing.T) {
	sftp, _ := newSFTP(t)

	listing, err := sftp.List(".")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if !strings.HasPrefix(listing.Path, "/") {
		t.Fatalf(`List(".") Path = %q, want an absolute path`, listing.Path)
	}
}

// 편집기 왕복 — 규칙은 sftpedit 에 있고, 여기서는 모바일 표면이 그걸 제대로 부르는지 본다.
func TestSFTPReadTextFileRejectsWhatCannotBeEdited(t *testing.T) {
	sftp, dir := newSFTP(t)

	binaryPath := filepath.Join(dir, "blob.bin")
	if err := os.WriteFile(binaryPath, []byte{'a', 0x00, 'b'}, 0o644); err != nil {
		t.Fatalf("seed binary: %v", err)
	}
	if _, err := sftp.ReadTextFile(binaryPath); err == nil {
		t.Fatal("binary content should not be editable")
	}
	if _, err := sftp.ReadTextFile(dir); err == nil {
		t.Fatal("a directory should not be editable")
	}
}

func TestSFTPWriteTextFileSavesAtomicallyAndKeepsMode(t *testing.T) {
	sftp, dir := newSFTP(t)

	target := filepath.Join(dir, "config.conf")
	if err := os.WriteFile(target, []byte("original\n"), 0o600); err != nil {
		t.Fatalf("seed file: %v", err)
	}

	loaded, err := sftp.ReadTextFile(target)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if loaded.Content != "original\n" {
		t.Fatalf("content = %q, want the file's text", loaded.Content)
	}

	if err := sftp.WriteTextFile(WriteTextFileRequest{
		Path:          target,
		Content:       "edited\n",
		ExpectedSize:  &loaded.Size,
		ExpectedMtime: loaded.Mtime,
	}); err != nil {
		t.Fatalf("write: %v", err)
	}

	saved, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(saved) != "edited\n" {
		t.Fatalf("saved = %q, want the edited text", string(saved))
	}
	// 임시 파일 + rename 이므로 원본 권한이 유지돼야 한다.
	info, err := os.Stat(target)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want the original 600", info.Mode().Perm())
	}
	// 임시 파일이 남지 않아야 한다.
	if _, err := os.Stat(filepath.Join(dir, ".config.conf.dolgate-tmp")); !os.IsNotExist(err) {
		t.Fatal("the temp file should be gone after a successful save")
	}
}

// 다른 곳에서 파일이 바뀌었으면 조용히 덮어쓰지 않고 충돌로 알린다.
func TestSFTPWriteTextFileReportsConflict(t *testing.T) {
	sftp, dir := newSFTP(t)

	target := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(target, []byte("one\n"), 0o644); err != nil {
		t.Fatalf("seed file: %v", err)
	}
	loaded, err := sftp.ReadTextFile(target)
	if err != nil {
		t.Fatalf("read: %v", err)
	}

	if err := os.WriteFile(target, []byte("changed elsewhere\n"), 0o644); err != nil {
		t.Fatalf("modify file: %v", err)
	}

	err = sftp.WriteTextFile(WriteTextFileRequest{
		Path:          target,
		Content:       "mine\n",
		ExpectedSize:  &loaded.Size,
		ExpectedMtime: loaded.Mtime,
	})
	if err == nil {
		t.Fatal("a changed remote should report a conflict")
	}
	if !strings.Contains(err.Error(), "sftp-conflict:") {
		t.Fatalf("error = %v, want the sftp-conflict prefix", err)
	}

	// "덮어쓰기"를 고른 경우 — Force 로 통과한다.
	if err := sftp.WriteTextFile(WriteTextFileRequest{
		Path:    target,
		Content: "mine\n",
		Force:   true,
	}); err != nil {
		t.Fatalf("forced write: %v", err)
	}
	saved, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(saved) != "mine\n" {
		t.Fatalf("saved = %q, want the forced text", string(saved))
	}
}

func TestSFTPListReportsEntries(t *testing.T) {
	sftp, dir := newSFTP(t)

	if err := os.WriteFile(filepath.Join(dir, "note.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatalf("seed file: %v", err)
	}
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatalf("seed dir: %v", err)
	}

	listing, err := sftp.List(dir)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if listing.Path != dir {
		t.Errorf("listing path = %q, want %q", listing.Path, dir)
	}
	if len(listing.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(listing.Entries))
	}

	byName := map[string]int{}
	for i, entry := range listing.Entries {
		byName[entry.Name] = i
	}

	file := listing.Entries[byName["note.txt"]]
	if file.IsDirectory || file.Kind != "file" {
		t.Errorf("note.txt = kind %q isDir %v, want file/false", file.Kind, file.IsDirectory)
	}
	if file.Size != int64(len("hello")) {
		t.Errorf("note.txt size = %d, want %d", file.Size, len("hello"))
	}
	if file.Path != filepath.Join(dir, "note.txt") {
		t.Errorf("note.txt path = %q", file.Path)
	}
	// The browser sorts and formats on these, so they must be populated the same
	// way the desktop populates them.
	if file.Mtime == "" {
		t.Error("note.txt has no mtime")
	}
	if file.Permissions == "" {
		t.Error("note.txt has no permissions string")
	}

	sub := listing.Entries[byName["sub"]]
	if !sub.IsDirectory || sub.Kind != "folder" {
		t.Errorf("sub = kind %q isDir %v, want folder/true", sub.Kind, sub.IsDirectory)
	}
}

func TestSFTPListReportsSymlinkKind(t *testing.T) {
	sftp, dir := newSFTP(t)

	if err := os.WriteFile(filepath.Join(dir, "target.txt"), []byte("x"), 0o644); err != nil {
		t.Fatalf("seed file: %v", err)
	}
	if err := os.Symlink(filepath.Join(dir, "target.txt"), filepath.Join(dir, "link.txt")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	listing, err := sftp.List(dir)
	if err != nil {
		t.Fatalf("list: %v", err)
	}

	for _, entry := range listing.Entries {
		if entry.Name == "link.txt" {
			if entry.Kind != "symlink" {
				t.Errorf("link.txt kind = %q, want symlink", entry.Kind)
			}
			return
		}
	}
	t.Error("the symlink was not listed")
}

func TestSFTPListRejectsMissingDirectory(t *testing.T) {
	sftp, dir := newSFTP(t)

	if _, err := sftp.List(filepath.Join(dir, "nope")); err == nil {
		t.Error("expected an error listing a missing directory")
	}
}

func TestSFTPMkdirRenameRemove(t *testing.T) {
	sftp, dir := newSFTP(t)

	created := filepath.Join(dir, "created")
	if err := sftp.Mkdir(created); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if info, err := os.Stat(created); err != nil || !info.IsDir() {
		t.Fatalf("directory was not created: %v", err)
	}

	renamed := filepath.Join(dir, "renamed")
	if err := sftp.Rename(created, renamed); err != nil {
		t.Fatalf("rename: %v", err)
	}
	if _, err := os.Stat(created); !os.IsNotExist(err) {
		t.Error("the old path still exists after rename")
	}

	// Remove has to handle a directory as well as a file.
	if err := sftp.Remove(renamed); err != nil {
		t.Fatalf("remove directory: %v", err)
	}
	if _, err := os.Stat(renamed); !os.IsNotExist(err) {
		t.Error("the directory still exists after remove")
	}

	file := filepath.Join(dir, "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := sftp.Remove(file); err != nil {
		t.Fatalf("remove file: %v", err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Error("the file still exists after remove")
	}
}

// A link to a folder is a link. OpenSSH refuses to remove it as a folder, so a
// folder that holds one could not be deleted from the phone at all. The in-memory
// server is as strict about it as OpenSSH; the fixture above is not.
func TestSFTPRemovesALinkToAFolder(t *testing.T) {
	near, far := net.Pipe()
	server := sftppkg.NewRequestServer(far, sftppkg.InMemHandler())
	go func() { _ = server.Serve() }()
	client, err := sftppkg.NewClientPipe(near, near)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	if err := client.MkdirAll("/mnt/data"); err != nil {
		t.Fatal(err)
	}
	if err := client.Symlink("/mnt/data", "/link"); err != nil {
		t.Fatal(err)
	}

	if err := remove(client, "/link"); err != nil {
		t.Fatalf("remove a link to a folder: %v", err)
	}
	if _, err := client.Lstat("/link"); err == nil {
		t.Error("the link is still there")
	}
	if _, err := client.Stat("/mnt/data"); err != nil {
		t.Errorf("the folder it pointed to is gone: %v", err)
	}
}

func TestSFTPChmod(t *testing.T) {
	sftp, dir := newSFTP(t)

	remote := filepath.Join(dir, "perm.txt")
	if err := os.WriteFile(remote, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}

	if err := sftp.Chmod(remote, 0o600); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	info, err := os.Stat(remote)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("mode = %o, want 600", info.Mode().Perm())
	}
}

func TestSFTPStat(t *testing.T) {
	sftp, dir := newSFTP(t)

	remote := filepath.Join(dir, "stat.txt")
	if err := os.WriteFile(remote, []byte("hello"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}

	entry, err := sftp.Stat(remote)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if entry.Name != "stat.txt" || entry.Size != 5 || entry.Kind != "file" {
		t.Errorf("entry = %+v", entry)
	}

	if _, err := sftp.Stat(filepath.Join(dir, "missing")); err == nil {
		t.Error("expected an error stat-ing a missing path")
	}
}

func TestSFTPCloseIsIdempotentAndBlocksFurtherUse(t *testing.T) {
	sftp, dir := newSFTP(t)

	if err := sftp.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := sftp.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}

	if _, err := sftp.List(dir); err != ErrSFTPClosed {
		t.Errorf("List after close returned %v, want ErrSFTPClosed", err)
	}
	if err := sftp.Mkdir(filepath.Join(dir, "x")); err != ErrSFTPClosed {
		t.Errorf("Mkdir after close returned %v, want ErrSFTPClosed", err)
	}
}

func TestStartSFTPFailsOnClosedConnection(t *testing.T) {
	server := newTestServer(t)
	conn, err := dialConn("conn-1", server.Target(), sshconn.DefaultConfig)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	if _, err := conn.StartSFTP(context.Background()); err == nil {
		t.Error("expected StartSFTP to fail on a closed connection")
	}
}

// A shell and an SFTP session share one transport, so opening both must work.
func TestSFTPCoexistsWithAShell(t *testing.T) {
	server := newTestServer(t)
	conn, err := dialConn("conn-1", server.Target(), sshconn.DefaultConfig)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	shell, err := conn.StartShell(context.Background(), ShellOptions{Term: TerminalXterm256})
	if err != nil {
		t.Fatalf("start shell: %v", err)
	}
	defer shell.Close()

	sftp, err := conn.StartSFTP(context.Background())
	if err != nil {
		t.Fatalf("start sftp: %v", err)
	}
	defer sftp.Close()

	dir := t.TempDir()
	if _, err := sftp.List(dir); err != nil {
		t.Fatalf("list while a shell is open: %v", err)
	}
	if err := shell.SendData([]byte("still-alive\n")); err != nil {
		t.Fatalf("shell write while sftp is open: %v", err)
	}
	waitForRing(t, shell, "still-alive\n")
}
