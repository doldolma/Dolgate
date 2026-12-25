package sftp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
)

// tailnet 경유 전송이 끊기면 OS 소켓 문구가 아니라 tsnet 의 사용자 공간 스택(gvisor
// netstack) 문구로 온다 — "connection aborted". 놓치면 unknown 으로 분류돼 화면이 단절을
// 단절로 알려 주지 못한다.
func TestClassifyTransferErrorRecognizesNetstackDrops(t *testing.T) {
	for _, message := range []string{
		"sftp: write packet: connection aborted",
		"sftp: read packet: connection reset by peer",
	} {
		if got := classifyTransferError(errors.New(message)); got != transferErrorConnectionLost {
			t.Fatalf("classifyTransferError(%q) = %q, want %q", message, got, transferErrorConnectionLost)
		}
	}
}

func TestTransferProgressReporterEmitsImmediatelyForItemChangesAndThrottlesSamples(t *testing.T) {
	now := time.Unix(0, 0)
	current := now
	emitted := make([]protocol.Event, 0, 4)
	progress := newTransferProgress(now)
	progress.bytesTotal = 1024

	reporter := newTransferProgressReporter(
		"job-1",
		progress,
		func(event protocol.Event) {
			emitted = append(emitted, event)
		},
		func() time.Time { return current },
	)

	reporter.emitRunning("first.bin", "", true)
	if len(emitted) != 1 {
		t.Fatalf("expected initial running event, got %d", len(emitted))
	}

	progress.addBytesCompleted(128)
	current = current.Add(100 * time.Millisecond)
	reporter.emitRunning("second.bin", "", false)
	if len(emitted) != 2 {
		t.Fatalf("expected active-item change to emit immediately, got %d", len(emitted))
	}

	progress.addBytesCompleted(128)
	current = current.Add(100 * time.Millisecond)
	reporter.emitRunning("", "", false)
	if len(emitted) != 2 {
		t.Fatalf("expected throttled running event count to stay at 2, got %d", len(emitted))
	}

	progress.addBytesCompleted(128)
	current = current.Add(300 * time.Millisecond)
	reporter.emitRunning("", "", false)
	if len(emitted) != 3 {
		t.Fatalf("expected throttled running event to emit after interval, got %d", len(emitted))
	}

	payload, ok := emitted[2].Payload.(protocol.SFTPTransferProgressPayload)
	if !ok {
		t.Fatalf("expected transfer payload, got %#v", emitted[2].Payload)
	}
	if payload.ActiveItemName != "second.bin" {
		t.Fatalf("expected active item name to be preserved, got %q", payload.ActiveItemName)
	}
	if payload.SpeedBytesPerSecond <= 0 {
		t.Fatalf("expected positive throughput sample, got %f", payload.SpeedBytesPerSecond)
	}

	current = current.Add(10 * time.Millisecond)
	reporter.emitTerminal(protocol.EventSFTPTransferCancelled, "cancelled", "", "")
	if len(emitted) != 4 {
		t.Fatalf("expected terminal event to bypass throttling, got %d", len(emitted))
	}
}

func TestTransferFileContentsUsesConcurrentRemoteWritePath(t *testing.T) {
	progress := newTransferProgress(time.Unix(0, 0))
	progress.bytesTotal = int64(len("hello over sftp"))
	reporter := newTransferProgressReporter(
		"job-1",
		progress,
		func(protocol.Event) {},
		time.Now,
	)
	target := &fakeConcurrentTarget{}

	if err := transferFileContents(
		&simpleReadCloser{Reader: bytes.NewBufferString("hello over sftp")},
		target,
		reporter,
		"/source.txt",
		"/target.txt",
	); err != nil {
		t.Fatalf("transferFileContents returned error: %v", err)
	}

	if !target.readFromCalled {
		t.Fatalf("expected concurrent remote write path to be used")
	}
	if target.concurrency != transferConcurrentRequestsPerFile {
		t.Fatalf("expected concurrency %d, got %d", transferConcurrentRequestsPerFile, target.concurrency)
	}
	if target.buffer.String() != "hello over sftp" {
		t.Fatalf("unexpected transferred content: %q", target.buffer.String())
	}
}

func TestTransferFileContentsUsesWriterToDownloadPath(t *testing.T) {
	progress := newTransferProgress(time.Unix(0, 0))
	progress.bytesTotal = int64(len("download me"))
	reporter := newTransferProgressReporter(
		"job-1",
		progress,
		func(protocol.Event) {},
		time.Now,
	)
	source := &writerToReadCloser{content: []byte("download me")}
	target := &bufferWriteCloser{}

	if err := transferFileContents(source, target, reporter, "/remote/download.txt", "/local/download.txt"); err != nil {
		t.Fatalf("transferFileContents returned error: %v", err)
	}

	if !source.writeToCalled {
		t.Fatalf("expected writer-to download path to be used")
	}
	if target.buffer.String() != "download me" {
		t.Fatalf("unexpected transferred content: %q", target.buffer.String())
	}
}

func TestTransferFileContentsAnnotatesSourceReadPermissionDenied(t *testing.T) {
	reporter := newTransferProgressReporter(
		"job-1",
		newTransferProgress(time.Unix(0, 0)),
		func(protocol.Event) {},
		time.Now,
	)

	err := transferFileContents(
		&errorReadCloser{err: os.ErrPermission},
		&bufferWriteCloser{},
		reporter,
		"/private/source.txt",
		"/target/source.txt",
	)
	if err == nil {
		t.Fatal("expected permission error")
	}

	var transferErr *transferError
	if !errors.As(err, &transferErr) {
		t.Fatalf("expected transferError, got %T: %v", err, err)
	}
	if transferErr.Code != transferErrorPermissionDenied {
		t.Fatalf("expected permission denied code, got %q", transferErr.Code)
	}
	if transferErr.Operation != "source_read" {
		t.Fatalf("expected source_read operation, got %q", transferErr.Operation)
	}
	if transferErr.Path != "/private/source.txt" {
		t.Fatalf("expected source path, got %q", transferErr.Path)
	}
}

func TestTransferFileContentsAnnotatesTargetWritePermissionDenied(t *testing.T) {
	reporter := newTransferProgressReporter(
		"job-1",
		newTransferProgress(time.Unix(0, 0)),
		func(protocol.Event) {},
		time.Now,
	)

	err := transferFileContents(
		&simpleReadCloser{Reader: bytes.NewBufferString("payload")},
		&errorWriteCloser{err: os.ErrPermission},
		reporter,
		"/source/payload.txt",
		"/restricted/payload.txt",
	)
	if err == nil {
		t.Fatal("expected permission error")
	}

	var transferErr *transferError
	if !errors.As(err, &transferErr) {
		t.Fatalf("expected transferError, got %T: %v", err, err)
	}
	if transferErr.Code != transferErrorPermissionDenied {
		t.Fatalf("expected permission denied code, got %q", transferErr.Code)
	}
	if transferErr.Operation != "target_write" {
		t.Fatalf("expected target_write operation, got %q", transferErr.Operation)
	}
	if transferErr.Path != "/restricted/payload.txt" {
		t.Fatalf("expected target path, got %q", transferErr.Path)
	}
}

func TestCopyFileWithProgressCancelsBlockedTransfer(t *testing.T) {
	progress := newTransferProgress(time.Unix(0, 0))
	progress.bytesTotal = 1024
	reporter := newTransferProgressReporter(
		"job-1",
		progress,
		func(protocol.Event) {},
		time.Now,
	)
	source := &blockingReadCloser{
		reader: bytes.NewBuffer(make([]byte, 1024)),
	}
	target := newBlockingWriteCloser()
	sourceFS := fakeFilesystemAccessor{
		openFile: source,
	}
	targetFS := fakeFilesystemAccessor{
		createFile: target,
	}
	ctx, cancel := context.WithCancel(context.Background())
	resultCh := make(chan error, 1)

	go func() {
		resultCh <- copyFileWithProgress(
			ctx,
			sourceFS,
			targetFS,
			"/source.bin",
			"/target.bin",
			"job-1",
			newTransferPauseController(),
			transferMetadataOptions{},
			fakeFileInfo{name: "source.bin", size: 1024},
			nil,
			newTransferCleanupTracker(func(string) error { return nil }),
			reporter,
		)
	}()

	time.Sleep(50 * time.Millisecond)
	cancel()

	select {
	case err := <-resultCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context cancellation, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for cancelled transfer to return")
	}

	if !target.closed {
		t.Fatal("expected target file handle to be closed on cancellation")
	}
	if !source.closed {
		t.Fatal("expected source file handle to be closed on cancellation")
	}
}

func TestCopyFileWithProgressAnnotatesRemoteTargetPermissionDenied(t *testing.T) {
	reporter := newTransferProgressReporter(
		"job-1",
		newTransferProgress(time.Unix(0, 0)),
		func(protocol.Event) {},
		time.Now,
	)
	sourceFS := fakeFilesystemAccessor{
		openFile: &simpleReadCloser{Reader: bytes.NewBufferString("payload")},
	}
	targetFS := fakeFilesystemAccessor{
		createErr: &sftppkg.StatusError{Code: 3},
	}

	err := copyFileWithProgress(
		context.Background(),
		sourceFS,
		targetFS,
		"/source/payload.txt",
		"/restricted/payload.txt",
		"job-1",
		newTransferPauseController(),
		transferMetadataOptions{},
		fakeFileInfo{name: "payload.txt", size: int64(len("payload"))},
		nil,
		newTransferCleanupTracker(func(string) error { return nil }),
		reporter,
	)
	if err == nil {
		t.Fatal("expected permission error")
	}

	var transferErr *transferError
	if !errors.As(err, &transferErr) {
		t.Fatalf("expected transferError, got %T: %v", err, err)
	}
	if transferErr.Code != transferErrorPermissionDenied {
		t.Fatalf("expected permission denied code, got %q", transferErr.Code)
	}
	if transferErr.Operation != "target_create" {
		t.Fatalf("expected target_create operation, got %q", transferErr.Operation)
	}
	if transferErr.Path != "/restricted/payload.txt" {
		t.Fatalf("expected target path, got %q", transferErr.Path)
	}
}

func TestCopyFileWithProgressAnnotatesLocalSourcePermissionDenied(t *testing.T) {
	reporter := newTransferProgressReporter(
		"job-1",
		newTransferProgress(time.Unix(0, 0)),
		func(protocol.Event) {},
		time.Now,
	)
	sourceFS := fakeFilesystemAccessor{
		openErr: os.ErrPermission,
	}
	targetFS := fakeFilesystemAccessor{}

	err := copyFileWithProgress(
		context.Background(),
		sourceFS,
		targetFS,
		"/private/source.txt",
		"/target/source.txt",
		"job-1",
		newTransferPauseController(),
		transferMetadataOptions{},
		fakeFileInfo{name: "source.txt", size: 0},
		nil,
		newTransferCleanupTracker(func(string) error { return nil }),
		reporter,
	)
	if err == nil {
		t.Fatal("expected permission error")
	}

	var transferErr *transferError
	if !errors.As(err, &transferErr) {
		t.Fatalf("expected transferError, got %T: %v", err, err)
	}
	if transferErr.Code != transferErrorPermissionDenied {
		t.Fatalf("expected permission denied code, got %q", transferErr.Code)
	}
	if transferErr.Operation != "source_open" {
		t.Fatalf("expected source_open operation, got %q", transferErr.Operation)
	}
	if transferErr.Path != "/private/source.txt" {
		t.Fatalf("expected source path, got %q", transferErr.Path)
	}
}

func TestCopyFileWithProgressUsesPartialFileThenRenames(t *testing.T) {
	sourceDir := t.TempDir()
	targetDir := t.TempDir()
	sourcePath := filepath.Join(sourceDir, "payload.txt")
	targetPath := filepath.Join(targetDir, "payload.txt")
	sourceMtime := time.Unix(1_700_000_000, 0)

	if err := os.WriteFile(sourcePath, []byte("new payload"), 0o600); err != nil {
		t.Fatalf("write source: %v", err)
	}
	if err := os.Chtimes(sourcePath, sourceMtime, sourceMtime); err != nil {
		t.Fatalf("set source mtime: %v", err)
	}
	if err := os.WriteFile(targetPath, []byte("old payload"), 0o644); err != nil {
		t.Fatalf("write existing target: %v", err)
	}
	sourceInfo, err := os.Stat(sourcePath)
	if err != nil {
		t.Fatalf("stat source: %v", err)
	}
	replaced, err := os.Stat(targetPath)
	if err != nil {
		t.Fatalf("stat existing target: %v", err)
	}

	reporter := newTransferProgressReporter(
		"job-1",
		newTransferProgress(time.Unix(0, 0)),
		func(protocol.Event) {},
		time.Now,
	)
	cleanup := newTransferCleanupTracker(os.Remove)

	if err := copyFileWithProgress(
		context.Background(),
		localFilesystemAccessor{},
		localFilesystemAccessor{},
		sourcePath,
		targetPath,
		"job-1",
		newTransferPauseController(),
		transferMetadataOptions{preserveMtime: true, preservePermissions: true},
		sourceInfo,
		replaced,
		cleanup,
		reporter,
	); err != nil {
		t.Fatalf("copy with partial file failed: %v", err)
	}

	content, err := os.ReadFile(targetPath)
	if err != nil {
		t.Fatalf("read target: %v", err)
	}
	if string(content) != "new payload" {
		t.Fatalf("unexpected target content: %q", content)
	}
	partialPath := filepath.Join(targetDir, ".payload.txt.dolgate-partial.job-1")
	if _, err := os.Stat(partialPath); !os.IsNotExist(err) {
		t.Fatalf("expected partial file to be removed, stat err=%v", err)
	}
	targetInfo, err := os.Stat(targetPath)
	if err != nil {
		t.Fatalf("stat target: %v", err)
	}
	if !targetInfo.ModTime().Equal(sourceMtime) {
		t.Fatalf("expected mtime %s, got %s", sourceMtime, targetInfo.ModTime())
	}
}

func TestBuildPartialTransferPathPreservesEdgeNamesAndSanitizesJobID(t *testing.T) {
	jobID := "job:1/../bad id!_"
	wantSuffix := ".dolgate-partial.job1badid_"
	names := []string{
		"[붙임2] 전력시장운영규칙전문(260318)_PDF.pdf",
		" leading space.txt",
		"trailing space .txt ",
		"quote's;glob*.txt",
		"line\nbreak.txt",
		"-rf.txt",
	}

	for _, name := range names {
		t.Run(strings.ReplaceAll(name, "\n", "\\n"), func(t *testing.T) {
			targetPath := filepath.Join("target", name)
			partialPath := buildPartialTransferPath(localFilesystemAccessor{}, targetPath, jobID)
			expected := filepath.Join("target", "."+name+wantSuffix)
			if partialPath != expected {
				t.Fatalf("partial path = %q, want %q", partialPath, expected)
			}
		})
	}
}

func TestCopyFileWithProgressKeepsFinalPathUntouchedUntilPartialRenameForEdgeNames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("edge-case filename corpus includes POSIX-only names")
	}
	names := []string{
		"[붙임2] 전력시장운영규칙전문(260318)_PDF.pdf",
		" leading space.txt",
		"trailing space .txt ",
		"quote's;glob*.txt",
		"line\nbreak.txt",
		"-rf.txt",
	}

	for _, name := range names {
		t.Run(strings.ReplaceAll(name, "\n", "\\n"), func(t *testing.T) {
			sourceDir := t.TempDir()
			targetDir := t.TempDir()
			sourcePath := filepath.Join(sourceDir, name)
			targetPath := filepath.Join(targetDir, name)
			if err := os.WriteFile(sourcePath, []byte("new payload"), 0o600); err != nil {
				t.Fatalf("write source: %v", err)
			}
			if err := os.WriteFile(targetPath, []byte("old payload"), 0o644); err != nil {
				t.Fatalf("write existing target: %v", err)
			}
			sourceInfo, err := os.Stat(sourcePath)
			if err != nil {
				t.Fatalf("stat source: %v", err)
			}
			replaced, err := os.Stat(targetPath)
			if err != nil {
				t.Fatalf("stat existing target: %v", err)
			}

			beforeRenameCalled := false
			targetFS := recordingFilesystemAccessor{
				beforeRename: func(partialPath string, finalPath string) {
					beforeRenameCalled = true
					if finalPath != targetPath {
						t.Fatalf("rename final path = %q, want %q", finalPath, targetPath)
					}
					if content, err := os.ReadFile(targetPath); err != nil || string(content) != "old payload" {
						t.Fatalf("final path changed before rename: %q (%v)", content, err)
					}
					if _, err := os.Stat(partialPath); err != nil {
						t.Fatalf("partial path should exist before rename: %v", err)
					}
					expectedPartial := filepath.Join(targetDir, "."+name+".dolgate-partial.job1badid_")
					if partialPath != expectedPartial {
						t.Fatalf("partial path = %q, want %q", partialPath, expectedPartial)
					}
				},
			}

			reporter := newTransferProgressReporter(
				"job:1/../bad id!_",
				newTransferProgress(time.Unix(0, 0)),
				func(protocol.Event) {},
				time.Now,
			)
			cleanup := newTransferCleanupTracker(os.Remove)

			if err := copyFileWithProgress(
				context.Background(),
				localFilesystemAccessor{},
				targetFS,
				sourcePath,
				targetPath,
				"job:1/../bad id!_",
				newTransferPauseController(),
				transferMetadataOptions{preserveMtime: true},
				sourceInfo,
				replaced,
				cleanup,
				reporter,
			); err != nil {
				t.Fatalf("copy with partial file failed: %v", err)
			}
			if !beforeRenameCalled {
				t.Fatal("expected rename hook to run")
			}
			content, err := os.ReadFile(targetPath)
			if err != nil {
				t.Fatalf("read final target: %v", err)
			}
			if string(content) != "new payload" {
				t.Fatalf("unexpected final content: %q", content)
			}
			partialPath := filepath.Join(targetDir, "."+name+".dolgate-partial.job1badid_")
			if _, err := os.Stat(partialPath); !os.IsNotExist(err) {
				t.Fatalf("expected partial file to be removed, stat err=%v", err)
			}
		})
	}
}

func TestTransferPaceFollowsTheConnection(t *testing.T) {
	pace := newTransferPace()
	steps := func(elapsed time.Duration, times int) int {
		for range times {
			pace.took(elapsed)
		}
		return len(pace.next())
	}
	if got := len(pace.next()); got != transferSmallestStep {
		t.Errorf("starts at %d", got)
	}
	// 멀지만 빠른 서버(왕복 0.6초)는 크게 옮겨야 빠르다.
	if got := steps(600*time.Millisecond, 10); got != transferLargestStep {
		t.Errorf("a distant server settles at %d", got)
	}
	if got := steps(1500*time.Millisecond, 10); got != transferLargestStep {
		t.Errorf("a comfortable pace changed to %d", got)
	}
	// 느린 연결은 작게 옮겨야 진행률이 움직인다.
	if got := steps(8*time.Second, 10); got != transferSmallestStep {
		t.Errorf("a slow connection settles at %d", got)
	}
}

func TestTransferPauseControllerBlocksUntilResume(t *testing.T) {
	controller := newTransferPauseController()
	controller.Pause()

	resultCh := make(chan error, 1)
	go func() {
		resultCh <- controller.Wait(context.Background())
	}()

	select {
	case err := <-resultCh:
		t.Fatalf("wait returned before resume: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	controller.Resume()
	select {
	case err := <-resultCh:
		if err != nil {
			t.Fatalf("wait returned error: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for resume")
	}
}

func TestRunTransferCollectsFailedItemsAndContinues(t *testing.T) {
	sourceDir := t.TempDir()
	targetDir := t.TempDir()
	okPath := filepath.Join(sourceDir, "ok.txt")
	missingPath := filepath.Join(sourceDir, "missing.txt")
	if err := os.WriteFile(okPath, []byte("ok"), 0o644); err != nil {
		t.Fatalf("write ok source: %v", err)
	}

	events := make(chan protocol.Event, 16)
	service := New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	if err := service.StartTransfer("job-1", protocol.SFTPTransferStartPayload{
		Source: protocol.TransferEndpointPayload{
			Kind: "local",
			Path: sourceDir,
		},
		Target: protocol.TransferEndpointPayload{
			Kind: "local",
			Path: targetDir,
		},
		Items: []protocol.TransferItemPayload{
			{Name: "ok.txt", Path: okPath, Size: 2},
			{Name: "missing.txt", Path: missingPath},
		},
		ConflictResolution: "overwrite",
	}); err != nil {
		t.Fatalf("start transfer: %v", err)
	}

	var failed protocol.Event
	deadline := time.After(2 * time.Second)
	for {
		select {
		case failed = <-events:
			if failed.Type == protocol.EventSFTPTransferFailed {
				goto gotFailedEvent
			}
		case <-deadline:
			t.Fatal("timed out waiting for failed transfer event")
		}
	}

gotFailedEvent:

	if _, err := os.Stat(filepath.Join(targetDir, "ok.txt")); err != nil {
		t.Fatalf("expected successful item to be copied: %v", err)
	}
	payload, ok := failed.Payload.(protocol.SFTPTransferProgressPayload)
	if !ok {
		t.Fatalf("expected transfer progress payload, got %#v", failed.Payload)
	}
	if payload.CompletedItemCount != 1 {
		t.Fatalf("expected one completed item, got %d", payload.CompletedItemCount)
	}
	if payload.FailedItemCount != 1 || len(payload.FailedItems) != 1 {
		t.Fatalf("expected one failed item, got count=%d items=%#v", payload.FailedItemCount, payload.FailedItems)
	}
	if payload.FailedItems[0].Item.Name != "missing.txt" {
		t.Fatalf("unexpected failed item: %#v", payload.FailedItems[0])
	}
}

func TestPrepareDestinationAnnotatesOverwritePermissionDenied(t *testing.T) {
	targetFS := fakeFilesystemAccessor{
		statInfo:  fakeFileInfo{name: "existing.txt"},
		removeErr: os.ErrPermission,
	}

	_, _, _, _, err := prepareDestination(
		targetFS,
		fakeFileInfo{name: "source", isDir: true},
		"/restricted/existing.txt",
		"overwrite",
	)
	if err == nil {
		t.Fatal("expected permission error")
	}

	var transferErr *transferError
	if !errors.As(err, &transferErr) {
		t.Fatalf("expected transferError, got %T: %v", err, err)
	}
	if transferErr.Code != transferErrorPermissionDenied {
		t.Fatalf("expected permission denied code, got %q", transferErr.Code)
	}
	if transferErr.Operation != "target_remove" {
		t.Fatalf("expected target_remove operation, got %q", transferErr.Operation)
	}
	if transferErr.Path != "/restricted/existing.txt" {
		t.Fatalf("expected overwrite target path, got %q", transferErr.Path)
	}
}

type simpleReadCloser struct {
	io.Reader
}

func (reader *simpleReadCloser) Close() error {
	return nil
}

type fakeConcurrentTarget struct {
	buffer         bytes.Buffer
	readFromCalled bool
	concurrency    int
}

func (target *fakeConcurrentTarget) Write(buffer []byte) (int, error) {
	return target.buffer.Write(buffer)
}

func (target *fakeConcurrentTarget) Close() error {
	return nil
}

func (target *fakeConcurrentTarget) ReadFromWithConcurrency(
	reader io.Reader,
	concurrency int,
) (int64, error) {
	target.readFromCalled = true
	target.concurrency = concurrency
	return target.buffer.ReadFrom(reader)
}

type writerToReadCloser struct {
	content       []byte
	writeToCalled bool
}

func (reader *writerToReadCloser) Read(_ []byte) (int, error) {
	return 0, io.EOF
}

func (reader *writerToReadCloser) Close() error {
	return nil
}

func (reader *writerToReadCloser) WriteTo(writer io.Writer) (int64, error) {
	reader.writeToCalled = true
	written, err := writer.Write(reader.content)
	return int64(written), err
}

type bufferWriteCloser struct {
	buffer bytes.Buffer
}

func (writer *bufferWriteCloser) Write(buffer []byte) (int, error) {
	return writer.buffer.Write(buffer)
}

func (writer *bufferWriteCloser) Close() error {
	return nil
}

type errorReadCloser struct {
	err error
}

func (reader *errorReadCloser) Read([]byte) (int, error) {
	return 0, reader.err
}

func (reader *errorReadCloser) Close() error {
	return nil
}

type errorWriteCloser struct {
	err error
}

func (writer *errorWriteCloser) Write([]byte) (int, error) {
	return 0, writer.err
}

func (writer *errorWriteCloser) Close() error {
	return nil
}

type blockingReadCloser struct {
	reader *bytes.Buffer
	closed bool
}

func (reader *blockingReadCloser) Read(buffer []byte) (int, error) {
	return reader.reader.Read(buffer)
}

func (reader *blockingReadCloser) Close() error {
	reader.closed = true
	return nil
}

type blockingWriteCloser struct {
	closeCh chan struct{}
	closed  bool
}

func newBlockingWriteCloser() *blockingWriteCloser {
	return &blockingWriteCloser{
		closeCh: make(chan struct{}),
	}
}

func (writer *blockingWriteCloser) Write(_ []byte) (int, error) {
	<-writer.closeCh
	return 0, os.ErrClosed
}

func (writer *blockingWriteCloser) Close() error {
	if !writer.closed {
		writer.closed = true
		close(writer.closeCh)
	}
	return nil
}

type fakeFilesystemAccessor struct {
	openFile   io.ReadCloser
	openErr    error
	createFile io.WriteCloser
	createErr  error
	statInfo   os.FileInfo
	statErr    error
	readDirErr error
	mkdirErr   error
	removeErr  error
	renameErr  error
	chtimeErr  error
	chmodErr   error
}

func (accessor fakeFilesystemAccessor) Join(base string, elem ...string) string {
	return base
}

func (accessor fakeFilesystemAccessor) Dir(targetPath string) string {
	return targetPath
}

func (accessor fakeFilesystemAccessor) Base(targetPath string) string {
	return targetPath
}

func (accessor fakeFilesystemAccessor) Stat(string) (os.FileInfo, error) {
	if accessor.statErr != nil {
		return nil, accessor.statErr
	}
	if accessor.statInfo != nil {
		return accessor.statInfo, nil
	}
	return nil, os.ErrNotExist
}

func (accessor fakeFilesystemAccessor) ReadDir(string) ([]os.FileInfo, error) {
	if accessor.readDirErr != nil {
		return nil, accessor.readDirErr
	}
	return nil, nil
}

func (accessor fakeFilesystemAccessor) Open(string) (io.ReadCloser, error) {
	if accessor.openErr != nil {
		return nil, accessor.openErr
	}
	return accessor.openFile, nil
}

func (accessor fakeFilesystemAccessor) Create(string) (io.WriteCloser, error) {
	if accessor.createErr != nil {
		return nil, accessor.createErr
	}
	return accessor.createFile, nil
}

func (accessor fakeFilesystemAccessor) MkdirAll(string) error {
	return accessor.mkdirErr
}

func (accessor fakeFilesystemAccessor) Remove(string) error {
	return accessor.removeErr
}

func (accessor fakeFilesystemAccessor) RemoveDirectory(string) error {
	return accessor.removeErr
}

func (accessor fakeFilesystemAccessor) Rename(string, string) error {
	return accessor.renameErr
}

func (accessor fakeFilesystemAccessor) Replace(string, string) error {
	return accessor.renameErr
}

func (accessor fakeFilesystemAccessor) Lstat(targetPath string) (os.FileInfo, error) {
	return accessor.Stat(targetPath)
}

func (accessor fakeFilesystemAccessor) Chown(string, int, int) error {
	return nil
}

func (accessor fakeFilesystemAccessor) Chtimes(string, time.Time, time.Time) error {
	return accessor.chtimeErr
}

func (accessor fakeFilesystemAccessor) Chmod(string, os.FileMode) error {
	return accessor.chmodErr
}

type recordingFilesystemAccessor struct {
	localFilesystemAccessor
	beforeRename func(oldPath string, newPath string)
}

func (accessor recordingFilesystemAccessor) Replace(oldPath string, newPath string) error {
	if accessor.beforeRename != nil {
		accessor.beforeRename(oldPath, newPath)
	}
	return accessor.localFilesystemAccessor.Replace(oldPath, newPath)
}

type fakeFileInfo struct {
	name  string
	size  int64
	isDir bool
}

func (info fakeFileInfo) Name() string {
	return info.name
}

func (info fakeFileInfo) Size() int64 {
	return info.size
}

func (info fakeFileInfo) Mode() os.FileMode {
	if info.isDir {
		return os.ModeDir | 0o755
	}
	return 0o644
}

func (info fakeFileInfo) ModTime() time.Time {
	return time.Unix(0, 0)
}

func (info fakeFileInfo) IsDir() bool {
	return info.isDir
}

func (info fakeFileInfo) Sys() any {
	return nil
}

func TestExclusivePublication(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "tmp"), filepath.Join(dir, "final")
	for _, name := range []string{src, dst} {
		if err := os.WriteFile(name, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	err := publishExclusive(localFilesystemAccessor{}, src, dst)
	var transferErr *transferError
	if !errors.As(err, &transferErr) ||
		transferErr.Code != transferErrorDestinationExists ||
		transferErr.Operation != "target_link" ||
		transferErr.Path != dst {
		t.Fatalf("publishExclusive over an existing file = %#v", err)
	}
	if b, _ := os.ReadFile(dst); string(b) != dst {
		t.Fatal("overwritten")
	}
	if err := publishExclusive(localFilesystemAccessor{}, src, dst+"2"); err != nil {
		t.Fatal(err)
	}
}

// 링크를 쓸 수 없는 대상은 "지원 안 함" 으로 알린다 — 권한 문제로 보이면 에이전트가 엉뚱한 곳을 고친다.
func TestPublishExclusiveReportsUnsupportedLinks(t *testing.T) {
	err := publishExclusive(fakeFilesystemAccessor{}, "/dir/.a.dolgate-partial.job", "/dir/a")
	var transferErr *transferError
	if !errors.As(err, &transferErr) ||
		transferErr.Code != transferErrorOperationUnsupported ||
		transferErr.Operation != "target_link" ||
		transferErr.Path != "/dir/a" {
		t.Fatalf("publishExclusive without links = %#v", err)
	}
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&os.LinkError{Op: "link", Old: "/a/.x", New: "/a/x", Err: syscall.EPERM}, transferErrorOperationUnsupported},
		{&sftppkg.StatusError{Code: 4}, transferErrorOperationUnsupported},
		{&sftppkg.StatusError{Code: 8}, transferErrorOperationUnsupported},
		{os.ErrPermission, transferErrorOperationUnsupported},
		{sftppkg.ErrSSHFxConnectionLost, transferErrorConnectionLost},
		{&os.LinkError{Op: "link", Old: "/a/.x", New: "/a/x", Err: syscall.ENOSPC}, transferErrorNoSpace},
	} {
		if got := linkFailureCode(tc.err, "/a/.x", "/a/x"); got != tc.want {
			t.Errorf("linkFailureCode(%v) = %q, want %q", tc.err, got, tc.want)
		}
	}
}

// 구조로 드러난 원인을 먼저 믿고, 문장은 경로를 뺀 뒤에만 본다.
func TestClassifyTransferErrorPrefersStructureAndIgnoresWordsInPaths(t *testing.T) {
	notADirectory := transferErrorNotADirectory
	if runtime.GOOS == "windows" {
		// 윈도우의 ENOTDIR 은 ERROR_PATH_NOT_FOUND 다 — 없는 경로로 읽는 것이 맞다.
		notADirectory = transferErrorNotFound
	}
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"errno over a path word", &os.PathError{Op: "write", Path: "/home/u/deepermind/x.bin", Err: syscall.ENOSPC}, transferErrorNoSpace},
		{"text over a path word", errors.New("write /home/u/deepermind/x.bin: no space left on device"), transferErrorNoSpace},
		{"folder named permission", errors.New("open /srv/permission denied/timeout/x: file exists"), transferErrorDestinationExists},
		{"unknown text with path words", errors.New("open /srv/eperm/permission/x: boom"), transferErrorUnknown},
		{"errno name only as a word", errors.New("rename failed: EROFS"), transferErrorReadOnly},
		{"errno name in lower case is not an errno", errors.New("open /srv/x: eperm-like failure"), transferErrorUnknown},
		{"read-only", &os.PathError{Op: "open", Path: "/ro/x", Err: syscall.EROFS}, transferErrorReadOnly},
		{"exists", &os.PathError{Op: "open", Path: "/x", Err: syscall.EEXIST}, transferErrorDestinationExists},
		{"is a directory", &os.PathError{Op: "open", Path: "/x", Err: syscall.EISDIR}, transferErrorIsADirectory},
		{"not a directory", &os.PathError{Op: "open", Path: "/x/y", Err: syscall.ENOTDIR}, notADirectory},
		{"missing", &os.PathError{Op: "open", Path: "/x", Err: syscall.ENOENT}, transferErrorNotFound},
		{"denied", &os.PathError{Op: "open", Path: "/x", Err: syscall.EACCES}, transferErrorPermissionDenied},
		{"generic SFTP failure", &sftppkg.StatusError{Code: 4}, transferErrorFailure},
		{"SFTP already exists", &sftppkg.StatusError{Code: 11}, transferErrorDestinationExists},
		{"SFTP write protect", &sftppkg.StatusError{Code: 12}, transferErrorReadOnly},
		{"SFTP no space", &sftppkg.StatusError{Code: 14}, transferErrorNoSpace},
		{"SFTP quota", &sftppkg.StatusError{Code: 15}, transferErrorNoSpace},
		{"SFTP not a directory", &sftppkg.StatusError{Code: 19}, transferErrorNotADirectory},
		{"SFTP is a directory", &sftppkg.StatusError{Code: 24}, transferErrorIsADirectory},
		{"SFTP bad message", &sftppkg.StatusError{Code: 5}, transferErrorUnknown},
		{"lost connection", fmt.Errorf("sftp: %w", sftppkg.ErrSSHFxConnectionLost), transferErrorConnectionLost},
		{"no connection", fmt.Errorf("sftp: %w", sftppkg.ErrSSHFxNoConnection), transferErrorConnectionLost},
		{"SFTP operation unsupported sentinel", sftppkg.ErrSSHFxOpUnsupported, transferErrorOperationUnsupported},
		{"unsupported by the accessor", fmt.Errorf("link: %w", errors.ErrUnsupported), transferErrorOperationUnsupported},
		{"SFTP no such path", &sftppkg.StatusError{Code: 10}, transferErrorNotFound},
		{"errno timeout", &os.PathError{Op: "read", Path: "/x", Err: syscall.ETIMEDOUT}, transferErrorTimeout},
		{"network timeout text", errors.New("read tcp 10.0.0.1:22: i/o timeout"), transferErrorTimeout},
		{"deadline", fmt.Errorf("stat: %w", context.DeadlineExceeded), transferErrorTimeout},
		{"timed out text", errors.New("operation timed out"), transferErrorTimeout},
		// 일반 SFTP 화면은 connection_lost 인 업로드를 다시 붙여 이어 보낸다 — 끊긴 파이프·연결 재설정이 그렇게 읽혀야 한다.
		{"broken pipe errno", &os.PathError{Op: "write", Path: "/x", Err: syscall.EPIPE}, transferErrorConnectionLost},
		{"reset errno", &os.PathError{Op: "read", Path: "/x", Err: syscall.ECONNRESET}, transferErrorConnectionLost},
		{"aborted errno", &os.PathError{Op: "read", Path: "/x", Err: syscall.ECONNABORTED}, transferErrorConnectionLost},
		{"broken pipe text", errors.New("write tcp 10.0.0.1:22: write: broken pipe"), transferErrorConnectionLost},
		{"quota errno", &os.PathError{Op: "write", Path: "/x", Err: syscall.EDQUOT}, transferErrorNoSpace},
		{"internal endpoint error", errors.New("endpoint 1234 not found"), transferErrorUnknown},
	} {
		if got := classifyTransferError(tc.err); got != tc.want {
			t.Errorf("%s: classifyTransferError(%v) = %q, want %q", tc.name, tc.err, got, tc.want)
		}
	}
	// 아는 경로는 공백이 들어 있어도 통째로 뺀다.
	spaced := errors.New(`sftp: "open /srv/my permission denied/x: no space left on device" (SSH_FX_FAILURE)`)
	if got := classifyTransferErrorAt(spaced, "/srv/my permission denied/x"); got != transferErrorNoSpace {
		t.Fatalf("classifyTransferErrorAt(spaced) = %q", got)
	}
}

func TestRequireRegularFileNamesTheKind(t *testing.T) {
	if err := requireRegularFile(fakeFileInfo{name: "a"}, "/a"); err != nil {
		t.Fatalf("regular file rejected: %v", err)
	}
	var transferErr *transferError
	err := requireRegularFile(fakeFileInfo{name: "dir", isDir: true}, "/dir")
	if !errors.As(err, &transferErr) || transferErr.Code != transferErrorIsADirectory || transferErr.Operation != "source_stat" || transferErr.Path != "/dir" {
		t.Fatalf("directory = %#v", err)
	}
	err = requireRegularFile(specialFileInfo{fakeFileInfo: fakeFileInfo{name: "pipe"}, mode: os.ModeNamedPipe | 0o600}, "/pipe")
	if !errors.As(err, &transferErr) || transferErr.Code != transferErrorNotAFile || !strings.Contains(transferErr.Detail, "named pipe") {
		t.Fatalf("named pipe = %#v", err)
	}
}

type specialFileInfo struct {
	fakeFileInfo
	mode os.FileMode
}

func (info specialFileInfo) Mode() os.FileMode { return info.mode }

func TestAnnotatedCloserNamesTheSide(t *testing.T) {
	err := annotatedCloser{Closer: &failingCloser{err: sftppkg.ErrSSHFxConnectionLost}, operation: "source_close", path: "/remote/a"}.Close()
	var transferErr *transferError
	if !errors.As(err, &transferErr) || transferErr.Code != transferErrorConnectionLost || transferErr.Operation != "source_close" || transferErr.Path != "/remote/a" {
		t.Fatalf("close error = %#v", err)
	}
	if err := (annotatedCloser{Closer: &failingCloser{}, operation: "target_close", path: "/a"}).Close(); err != nil {
		t.Fatalf("clean close = %v", err)
	}
}

type failingCloser struct{ err error }

func (closer *failingCloser) Close() error { return closer.err }

// 목록 대상이 파일이면 서버마다 다르게 답한다(OpenSSH 는 NO_SUCH_FILE, pkg/sftp 는 FAILURE). 한 번 더 보고 가른다.
func TestClassifyListErrorSeparatesFilesFromMissingPaths(t *testing.T) {
	file := func(string) (os.FileInfo, error) { return fakeFileInfo{name: "x"}, nil }
	missing := func(string) (os.FileInfo, error) { return nil, os.ErrNotExist }
	directory := func(string) (os.FileInfo, error) { return fakeFileInfo{name: "x", isDir: true}, nil }
	for _, tc := range []struct {
		name string
		stat func(string) (os.FileInfo, error)
		err  error
		want string
	}{
		{"file reported as missing", file, os.ErrNotExist, transferErrorNotADirectory},
		{"file reported as failure", file, &sftppkg.StatusError{Code: 4}, transferErrorNotADirectory},
		{"really missing", missing, os.ErrNotExist, transferErrorNotFound},
		{"directory without permission", directory, os.ErrPermission, transferErrorPermissionDenied},
		{"directory failure", directory, &sftppkg.StatusError{Code: 4}, transferErrorFailure},
	} {
		if got := classifyListError(tc.stat, "/srv/x", tc.err); got != tc.want {
			t.Errorf("%s: classifyListError = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestResolveHomeSaysWhenItFellBack(t *testing.T) {
	if home, ok := resolveHome(func(string) (string, error) { return "/volume1/homes/me", nil }); home != "/volume1/homes/me" || !ok {
		t.Fatalf("resolved = %q %v", home, ok)
	}
	// 홈이 진짜 "/" 인 서버(chroot 된 NAS)는 알려 준 것이므로 resolved 다.
	if home, ok := resolveHome(func(string) (string, error) { return "/", nil }); home != "/" || !ok {
		t.Fatalf("chroot = %q %v", home, ok)
	}
	for _, realPath := range []func(string) (string, error){
		func(string) (string, error) { return "", errors.New("realpath failed") },
		func(string) (string, error) { return "", nil },
	} {
		if home, ok := resolveHome(realPath); home != "/" || ok {
			t.Fatalf("fallback = %q %v", home, ok)
		}
	}
}

// 덮어쓰지 않는 전송은 원본이 없을 때 원인(없음·어느 단계·어느 경로)을 그대로 알린다.
func TestExclusiveTransferReportsWhyTheSourceIsUnusable(t *testing.T) {
	sourceDir := t.TempDir()
	targetDir := t.TempDir()
	for _, tc := range []struct {
		name string
		path string
		code string
	}{
		{"missing.txt", filepath.Join(sourceDir, "missing.txt"), transferErrorNotFound},
		{"folder", sourceDir, transferErrorIsADirectory},
	} {
		events := make(chan protocol.Event, 16)
		service := New(func(event protocol.Event) { events <- event })
		if err := service.StartTransfer("job-"+tc.name, protocol.SFTPTransferStartPayload{
			Source:             protocol.TransferEndpointPayload{Kind: "local", Path: sourceDir},
			Target:             protocol.TransferEndpointPayload{Kind: "local", Path: targetDir},
			Items:              []protocol.TransferItemPayload{{Name: tc.name, Path: tc.path}},
			ConflictResolution: "exclusive",
		}); err != nil {
			t.Fatal(err)
		}
		var failed protocol.SFTPTransferProgressPayload
		deadline := time.After(2 * time.Second)
	wait:
		for {
			select {
			case event := <-events:
				if event.Type == protocol.EventSFTPTransferFailed {
					failed = event.Payload.(protocol.SFTPTransferProgressPayload)
					break wait
				}
			case <-deadline:
				t.Fatalf("%s: no failure event", tc.name)
			}
		}
		service.Shutdown()
		if failed.ErrorCode != tc.code || failed.ErrorOperation != "source_stat" || failed.ErrorPath != tc.path || failed.ErrorItemName != tc.name {
			t.Fatalf("%s: failure = %#v", tc.name, failed)
		}
		if failed.DetailMessage == "" || failed.DetailMessage == "regular file required" {
			t.Fatalf("%s: detail = %q", tc.name, failed.DetailMessage)
		}
	}
}
