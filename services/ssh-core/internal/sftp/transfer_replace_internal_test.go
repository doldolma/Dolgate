package sftp

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	pkgsftp "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
)

// patientWatch 는 시험이 멈춤 판정에 걸리지 않게 넉넉히 기다린다.
var patientWatch = transferWatchTiming{
	interval:     5 * time.Second,
	probeTimeout: 5 * time.Second,
	maxFailures:  3,
	stall:        time.Minute,
	cancelGrace:  5 * time.Second,
}

// run 은 전송 하나를 끝까지 하고 마지막 소식을 돌려준다.
func (s *stallable) run(t *testing.T, payload protocol.SFTPTransferStartPayload) protocol.SFTPTransferProgressPayload {
	t.Helper()
	for _, endpoint := range []*protocol.TransferEndpointPayload{&payload.Source, &payload.Target} {
		if endpoint.Kind == "remote" {
			endpoint.EndpointID = "remote"
		}
	}
	if err := s.service.StartTransfer("job", payload); err != nil {
		t.Fatal(err)
	}
	return s.expect(t, "the end of the transfer", 20*time.Second, func(event protocol.Event) bool {
		return event.Type == protocol.EventSFTPTransferCompleted ||
			event.Type == protocol.EventSFTPTransferFailed ||
			event.Type == protocol.EventSFTPTransferCancelled
	}).Payload.(protocol.SFTPTransferProgressPayload)
}

// upload 는 name 이라는 이름으로 content 를 올린다(덮어쓰기).
func (s *stallable) upload(t *testing.T, name string, content []byte) protocol.SFTPTransferProgressPayload {
	t.Helper()
	source := writeFile(t, filepath.Join(t.TempDir(), "source.bin"), content, 0o600)
	return s.run(t, protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "local", Path: filepath.Dir(source)},
		Target:             protocol.TransferEndpointPayload{Kind: "remote", Path: s.root},
		Items:              []protocol.TransferItemPayload{{Name: name, Path: source}},
		ConflictResolution: "overwrite",
	})
}

func writeFile(t *testing.T, path string, content []byte, mode os.FileMode) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

func wantFile(t *testing.T, path string, content []byte, mode os.FileMode) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, content) {
		t.Errorf("%s holds %d bytes, want %d", filepath.Base(path), len(got), len(content))
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// 윈도우 파일에는 권한 비트가 없다(읽기 전용 여부로 0666·0444 만 돌려준다).
	if runtime.GOOS != "windows" && info.Mode().Perm() != mode {
		t.Errorf("%s has mode %v, want %v", filepath.Base(path), info.Mode().Perm(), mode)
	}
}

func wantNoPartials(t *testing.T, dir string) {
	t.Helper()
	_ = filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err == nil && strings.Contains(entry.Name(), ".dolgate-partial.") {
			t.Errorf("a temporary file was left behind: %s", entry.Name())
		}
		return nil
	})
}

// 덮어쓴 파일은 원래 권한을 지킨다. 실행 파일은 계속 실행되고, 나만 읽던 파일은 계속 나만 읽는다.
func TestReplacingAFileKeepsItsPermissions(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	for name, mode := range map[string]os.FileMode{"run.sh": 0o755, "id_ed25519": 0o600, "readonly.conf": 0o444} {
		target := writeFile(t, filepath.Join(fixture.root, name), bytes.Repeat([]byte("old"), 5000), mode)
		if end := fixture.upload(t, name, []byte("new")); end.Status != "completed" {
			t.Fatalf("%s: %#v", name, end)
		}
		wantFile(t, target, []byte("new"), mode)
	}
	wantNoPartials(t, fixture.root)

	// 원본의 권한을 옮기라고 했으면 그것이 이긴다.
	keep := true
	source := writeFile(t, filepath.Join(t.TempDir(), "run.sh"), []byte("newer"), 0o700)
	if end := fixture.run(t, protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "local", Path: filepath.Dir(source)},
		Target:             protocol.TransferEndpointPayload{Kind: "remote", Path: fixture.root},
		Items:              []protocol.TransferItemPayload{{Name: "run.sh", Path: source}},
		ConflictResolution: "overwrite",
		PreserveMetadata:   protocol.TransferMetadataPayload{Permissions: &keep},
	}); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, filepath.Join(fixture.root, "run.sh"), []byte("newer"), 0o700)
}

// 받는 쪽도 같다 — 데스크톱에서 이미 있는 파일 위에 내려받을 때.
func TestDownloadingOverAFileKeepsItsPermissions(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	remote := writeFile(t, filepath.Join(fixture.root, "run.sh"), []byte("new"), 0o644)
	localDir := t.TempDir()
	local := writeFile(t, filepath.Join(localDir, "run.sh"), []byte("old old old"), 0o755)
	if end := fixture.run(t, protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "remote", Path: fixture.root},
		Target:             protocol.TransferEndpointPayload{Kind: "local", Path: localDir},
		Items:              []protocol.TransferItemPayload{{Name: "run.sh", Path: remote}},
		ConflictResolution: "overwrite",
	}); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, local, []byte("new"), 0o755)
}

func TestReplacingAFileKeepsItsGroup(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	target := writeFile(t, filepath.Join(fixture.root, "shared.txt"), []byte("old"), 0o664)
	groups, err := os.Getgroups()
	if err != nil {
		t.Skip(err)
	}
	shared := -1
	for _, group := range groups {
		if group != groupOf(t, target) && os.Chown(target, -1, group) == nil {
			shared = group
			break
		}
	}
	if shared < 0 {
		t.Skip("this user belongs to one group only")
	}
	if end := fixture.upload(t, "shared.txt", []byte("new")); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, target, []byte("new"), 0o664)
	if got := groupOf(t, target); got != shared {
		t.Errorf("group = %d, want %d", got, shared)
	}
}

// ownedFS 는 주인을 바꾸지 못하는(root 가 아닌) 서버다.
type ownedFS struct {
	fakeFilesystemAccessor
	owner  *[2]int
	chowns *[][2]int
}

type ownedInfo struct {
	fakeFileInfo
	owner [2]int
}

func (info ownedInfo) Sys() any {
	return &pkgsftp.FileStat{UID: uint32(info.owner[0]), GID: uint32(info.owner[1])}
}

func (fs ownedFS) Stat(string) (os.FileInfo, error) { return ownedInfo{owner: *fs.owner}, nil }

func (fs ownedFS) Chown(_ string, uid int, gid int) error {
	*fs.chowns = append(*fs.chowns, [2]int{uid, gid})
	if uid != fs.owner[0] {
		return os.ErrPermission
	}
	fs.owner[1] = gid
	return nil
}

func TestReplacingSomeoneElsesFileKeepsAtLeastTheGroup(t *testing.T) {
	owner, chowns := [2]int{501, 20}, [][2]int(nil)
	keepReplacedAttributes(ownedFS{owner: &owner, chowns: &chowns}, "/srv/.a.partial", ownedInfo{owner: [2]int{33, 1000}})
	if owner != [2]int{501, 1000} {
		t.Errorf("the new file belongs to %v after %v, want me with the old group", owner, chowns)
	}
}

// 권한을 알려 주지 않는 서버에서는 0 으로 보인다. 그것을 권한으로 옮기면 아무도 못 읽는 파일이 된다.
func TestReplacingAFileOnAServerThatHidesPermissions(t *testing.T) {
	chmods := 0
	fs := chmodCountingFS{chmods: &chmods}
	keepReplacedAttributes(fs, "/srv/.a.partial", statInfo{&pkgsftp.FileStat{}})
	if chmods != 0 {
		t.Error("changed the mode to one the server never reported")
	}
	keepReplacedAttributes(fs, "/srv/.a.partial", statInfo{&pkgsftp.FileStat{Mode: 0o100640}})
	if chmods != 1 {
		t.Error("did not keep the reported mode")
	}
}

type chmodCountingFS struct {
	fakeFilesystemAccessor
	chmods *int
}

func (fs chmodCountingFS) Chmod(string, os.FileMode) error {
	*fs.chmods++
	return nil
}

type statInfo struct{ stat *pkgsftp.FileStat }

func (info statInfo) Name() string       { return "a" }
func (info statInfo) Size() int64        { return 0 }
func (info statInfo) Mode() os.FileMode  { return os.FileMode(info.stat.Mode & 0o777) }
func (info statInfo) ModTime() time.Time { return time.Time{} }
func (info statInfo) IsDir() bool        { return false }
func (info statInfo) Sys() any           { return info.stat }

// 닫을 때에야 디스크가 찼다고 알리는 서버가 있다. 다 쓰지 못한 파일로 원래 파일을 바꾸지 않는다.
func TestAFileThatCouldNotBeFinishedDoesNotReplaceTheOriginal(t *testing.T) {
	dir := t.TempDir()
	source := writeFile(t, filepath.Join(dir, "source"), []byte("new"), 0o644)
	target := writeFile(t, filepath.Join(dir, "target"), []byte("the original"), 0o644)
	sourceInfo, _ := os.Stat(source)
	replaced, _ := os.Stat(target)
	tracker := newTransferCleanupTracker(os.Remove)
	err := copyFileWithProgress(
		context.Background(), localFilesystemAccessor{}, fullDiskFS{}, source, target, "job",
		newTransferPauseController(), transferMetadataOptions{}, sourceInfo, replaced, tracker,
		newTransferProgressReporter("job", newTransferProgress(time.Now()), func(protocol.Event) {}, time.Now),
	)
	if ErrorCode(err) != transferErrorNoSpace {
		t.Errorf("err = %v", err)
	}
	wantFile(t, target, []byte("the original"), 0o644)
	wantNoPartials(t, dir)
}

type fullDiskFS struct{ localFilesystemAccessor }

type fullDiskFile struct{ io.WriteCloser }

func (fs fullDiskFS) Create(path string) (io.WriteCloser, error) {
	file, err := fs.localFilesystemAccessor.Create(path)
	return fullDiskFile{file}, err
}

func (file fullDiskFile) Close() error {
	_ = file.WriteCloser.Close()
	return syscall.ENOSPC
}

// 링크 위에 올리면 링크는 그대로 두고 그것이 가리키는 파일의 내용을 바꾼다.
func TestReplacingThroughALinkKeepsTheLink(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	real := writeFile(t, filepath.Join(fixture.root, "available", "site.conf"), bytes.Repeat([]byte("old"), 5000), 0o640)
	link := filepath.Join(fixture.root, "enabled.conf")
	if err := os.Symlink(filepath.Join("available", "site.conf"), link); err != nil {
		t.Fatal(err)
	}
	if end := fixture.upload(t, "enabled.conf", []byte("new")); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the link was replaced by a file: %v %v", info, err)
	}
	wantFile(t, real, []byte("new"), 0o640)
	wantNoPartials(t, fixture.root)
}

// 같은 서버 안에서 복사할 때는 대상 링크가 원본을 가리킬 수 있다. 바로 쓰면 원본을 비우게 되므로 그때는 링크를 바꾼다.
func TestCopyingOverALinkToTheSourceKeepsTheSource(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	source := writeFile(t, filepath.Join(fixture.root, "real.txt"), []byte("content"), 0o644)
	link := filepath.Join(fixture.root, "links", "real.txt")
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(source, link); err != nil {
		t.Fatal(err)
	}
	if end := fixture.run(t, protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "remote", Path: fixture.root},
		Target:             protocol.TransferEndpointPayload{Kind: "remote", Path: filepath.Dir(link)},
		Items:              []protocol.TransferItemPayload{{Name: "real.txt", Path: source}},
		ConflictResolution: "overwrite",
	}); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, source, []byte("content"), 0o644)
	wantFile(t, link, []byte("content"), 0o644)
}

// 파일은 내 것인데 폴더에는 쓸 수 없으면 바꿔치기할 자리가 없다. 그 파일에 바로 쓴다.
func TestReplacingAFileInAFolderICannotWriteTo(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write anywhere")
	}
	fixture := newStallable(t, patientWatch)
	dir := filepath.Join(fixture.root, "locked")
	target := writeFile(t, filepath.Join(dir, "app.conf"), bytes.Repeat([]byte("old"), 5000), 0o644)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	fixture.root = dir
	if end := fixture.upload(t, "app.conf", []byte("new")); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, target, []byte("new"), 0o644)
	// 새 파일은 만들 수 없다 — 조용히 넘어가지 않고 까닭을 알린다.
	if end := fixture.upload(t, "new.conf", []byte("new")); end.Status != "failed" || end.ErrorCode != transferErrorPermissionDenied {
		t.Errorf("creating a file there ended as %#v", end)
	}
}

// 한 번에 바꾸지 못하는 서버에서는 지우고 옮긴다. 지운 뒤에 옮기지 못하면 임시 파일이 하나뿐인 내용이라 남긴다.
func TestReplaceFallsBackToRemoveAndRename(t *testing.T) {
	dir := t.TempDir()
	target := writeFile(t, filepath.Join(dir, "a.txt"), []byte("old"), 0o644)
	partial := writeFile(t, filepath.Join(dir, ".a.txt.partial"), []byte("new"), 0o644)
	replaced, _ := os.Stat(target)
	tracker := newTransferCleanupTracker(os.Remove)
	tracker.Add(partial)
	if err := replaceWithPartial(noReplaceFS{}, tracker, partial, target, replaced); err != nil {
		t.Fatal(err)
	}
	wantFile(t, target, []byte("new"), 0o644)

	partial = writeFile(t, partial, []byte("newer"), 0o644)
	tracker.Add(partial)
	if err := replaceWithPartial(noReplaceFS{renameErr: os.ErrPermission}, tracker, partial, target, replaced); err == nil {
		t.Fatal("a failed rename must be reported")
	}
	tracker.CleanupAll()
	wantFile(t, partial, []byte("newer"), 0o644)
}

type noReplaceFS struct {
	localFilesystemAccessor
	renameErr error
}

func (noReplaceFS) Replace(string, string) error { return errors.ErrUnsupported }

func (fs noReplaceFS) Rename(oldPath string, newPath string) error {
	if fs.renameErr != nil {
		return fs.renameErr
	}
	return fs.localFilesystemAccessor.Rename(oldPath, newPath)
}

// 이름이 파일 시스템의 한도에 가까워도 올리고 받는다. 임시 이름은 더 길어지므로 앞부분만 쓴다.
func TestTransfersFilesWithVeryLongNames(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	name := strings.Repeat("가", 82) + ".txt" // 250바이트
	if end := fixture.upload(t, name, []byte("content")); end.Status != "completed" {
		t.Fatalf("upload: %#v", end)
	}
	localDir := t.TempDir()
	if end := fixture.run(t, protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "remote", Path: fixture.root},
		Target:             protocol.TransferEndpointPayload{Kind: "local", Path: localDir},
		Items:              []protocol.TransferItemPayload{{Name: name, Path: filepath.Join(fixture.root, name)}},
		ConflictResolution: "keepBoth",
	}); end.Status != "completed" {
		t.Fatalf("download: %#v", end)
	}
	if got, err := os.ReadFile(filepath.Join(localDir, name)); err != nil || string(got) != "content" {
		t.Errorf("downloaded %q, %v", got, err)
	}

	partial := filepath.Base(buildPartialTransferPath(localFilesystemAccessor{}, filepath.Join("dir", name), "0f8fad5b-d9cb-469f-a165-70867728950e"))
	if len(partial) > maxPartialNameBytes || !strings.HasPrefix(partial, ".가") || strings.ContainsRune(partial, '\uFFFD') {
		t.Errorf("temporary name %q is %d bytes", partial, len(partial))
	}
}

// 폴더를 자기 안에 복사하면 방금 만든 것까지 다시 복사해 끝나지 않는다. 아무것도 만들지 않고 알린다.
func TestCopyingAFolderIntoItselfIsRefused(t *testing.T) {
	fixture := newStallable(t, patientWatch)
	folder := filepath.Join(fixture.root, "docs")
	writeFile(t, filepath.Join(folder, "a.txt"), []byte("a"), 0o644)
	copyTo := func(name, dir string) protocol.SFTPTransferProgressPayload {
		return fixture.run(t, protocol.SFTPTransferStartPayload{
			Source:             protocol.TransferEndpointPayload{Kind: "remote", Path: fixture.root},
			Target:             protocol.TransferEndpointPayload{Kind: "remote", Path: dir},
			Items:              []protocol.TransferItemPayload{{Name: name, Path: folder, IsDirectory: true}},
			ConflictResolution: "keepBoth",
		})
	}
	if end := copyTo("docs", folder); end.Status != "failed" || end.ErrorCode != transferErrorIntoItself {
		t.Fatalf("%#v", end)
	}
	if entries, _ := os.ReadDir(folder); len(entries) != 1 {
		t.Errorf("the folder now holds %v", entries)
	}
	// 곁에 복사하는 것은 된다 — 이름이 같은 말로 시작해도 다른 폴더다.
	if end := copyTo("docs copy", fixture.root); end.Status != "completed" {
		t.Fatalf("%#v", end)
	}
	wantFile(t, filepath.Join(fixture.root, "docs copy", "a.txt"), []byte("a"), 0o644)
}

// 올리다 취소하거나 끊겨도 원래 있던 파일은 그대로다.
func TestInterruptedReplacementLeavesTheOriginalAlone(t *testing.T) {
	fixture := newStallable(t, quickWatch)
	target := writeFile(t, filepath.Join(fixture.root, "big.bin"), []byte("the original"), 0o755)
	fixture.startUpload(t, bigUpload)
	_ = fixture.service.CancelTransfer("job")
	end := fixture.expect(t, "cancellation", 5*time.Second, ofType(protocol.EventSFTPTransferCancelled))
	if left := end.Payload.(protocol.SFTPTransferProgressPayload).PartialPath; left != "" {
		t.Errorf("a cleaned-up cancellation reported a leftover: %s", left)
	}
	wantFile(t, target, []byte("the original"), 0o755)
	wantNoPartials(t, fixture.root)
}

// 연결이 끊겨 임시 파일을 지우지 못했으면 그 이름을 알린다. 앱이 그 서버에 다음에 붙을 때 지운다.
func TestLostConnectionReportsTheTemporaryFileItLeft(t *testing.T) {
	fixture := newStallable(t, quickWatch)
	target := writeFile(t, filepath.Join(fixture.root, "big.bin"), []byte("the original"), 0o755)
	fixture.startUpload(t, bigUpload)
	fixture.wire.shut()
	end := fixture.expect(t, "failure", 5*time.Second, ofType(protocol.EventSFTPTransferFailed)).Payload.(protocol.SFTPTransferProgressPayload)
	if end.ErrorCode != transferErrorConnectionLost {
		t.Errorf("error code = %q", end.ErrorCode)
	}
	if _, err := os.Stat(end.PartialPath); err != nil || !strings.Contains(end.PartialPath, ".dolgate-partial.") {
		t.Errorf("leftover = %q (%v)", end.PartialPath, err)
	}
	wantFile(t, target, []byte("the original"), 0o755)
}
