package sftp

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
)

const (
	transferConcurrentRequestsPerFile = 128
	transferFallbackBufferSize        = 1024 * 1024
	transferProgressEmitInterval      = 250 * time.Millisecond
)

const (
	transferErrorPermissionDenied     = "permission_denied"
	transferErrorNotFound             = "not_found"
	transferErrorOperationUnsupported = "operation_unsupported"
	transferErrorConnectionLost       = "connection_lost"
	transferErrorUnknown              = "unknown"
	// 아래 코드는 원인을 더 정확히 알리려고 더했다. 화면(TransferJob.errorCode)은 위의 다섯만 알아서
	// 이것들은 "모름" 과 같게 보이고 문구도 그대로다 — 원인을 쓰는 곳은 MCP 응답이다.
	transferErrorFailure           = "failure" // SSH_FX_FAILURE: 서버가 원인을 말하지 않았다
	transferErrorNotAFile          = "not_a_file"
	transferErrorIsADirectory      = "is_a_directory"
	transferErrorNotADirectory     = "not_a_directory"
	transferErrorDestinationExists = "destination_exists"
	transferErrorReadOnly          = "read_only"
	transferErrorNoSpace           = "no_space"
	transferErrorTimeout           = "timeout"
)

type filesystemAccessor interface {
	Join(base string, elem ...string) string
	Dir(targetPath string) string
	Base(targetPath string) string
	Stat(targetPath string) (os.FileInfo, error)
	ReadDir(targetPath string) ([]os.FileInfo, error)
	Open(targetPath string) (io.ReadCloser, error)
	Create(targetPath string) (io.WriteCloser, error)
	MkdirAll(targetPath string) error
	Remove(targetPath string) error
	RemoveDirectory(targetPath string) error
	Rename(oldPath string, newPath string) error
	Chtimes(targetPath string, atime time.Time, mtime time.Time) error
	Chmod(targetPath string, mode os.FileMode) error
}

type localFilesystemAccessor struct{}

func (localFilesystemAccessor) Join(base string, elem ...string) string {
	all := append([]string{base}, elem...)
	return filepath.Join(all...)
}

func (localFilesystemAccessor) Dir(targetPath string) string {
	return filepath.Dir(targetPath)
}

func (localFilesystemAccessor) Base(targetPath string) string {
	return filepath.Base(targetPath)
}

func (localFilesystemAccessor) Stat(targetPath string) (os.FileInfo, error) {
	return os.Stat(targetPath)
}

func (localFilesystemAccessor) ReadDir(targetPath string) ([]os.FileInfo, error) {
	entries, err := os.ReadDir(targetPath)
	if err != nil {
		return nil, err
	}
	items := make([]os.FileInfo, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		items = append(items, info)
	}
	return items, nil
}

func (localFilesystemAccessor) Open(targetPath string) (io.ReadCloser, error) {
	return os.Open(targetPath)
}

func (localFilesystemAccessor) Create(targetPath string) (io.WriteCloser, error) {
	return os.Create(targetPath)
}

func (localFilesystemAccessor) MkdirAll(targetPath string) error {
	return os.MkdirAll(targetPath, 0o755)
}

func (localFilesystemAccessor) Remove(targetPath string) error {
	return os.Remove(targetPath)
}

func (localFilesystemAccessor) RemoveDirectory(targetPath string) error {
	return os.Remove(targetPath)
}

func (localFilesystemAccessor) Rename(oldPath string, newPath string) error {
	return os.Rename(oldPath, newPath)
}

func (localFilesystemAccessor) Chtimes(targetPath string, atime time.Time, mtime time.Time) error {
	return os.Chtimes(targetPath, atime, mtime)
}

func (localFilesystemAccessor) Chmod(targetPath string, mode os.FileMode) error {
	return os.Chmod(targetPath, mode)
}

type remoteFilesystemAccessor struct {
	client *sftppkg.Client
}

func (accessor remoteFilesystemAccessor) Join(base string, elem ...string) string {
	all := append([]string{base}, elem...)
	return path.Join(all...)
}

func (accessor remoteFilesystemAccessor) Dir(targetPath string) string {
	return path.Dir(targetPath)
}

func (accessor remoteFilesystemAccessor) Base(targetPath string) string {
	return path.Base(targetPath)
}

func (accessor remoteFilesystemAccessor) Stat(targetPath string) (os.FileInfo, error) {
	return accessor.client.Stat(targetPath)
}

func (accessor remoteFilesystemAccessor) ReadDir(targetPath string) ([]os.FileInfo, error) {
	return accessor.client.ReadDir(targetPath)
}

func (accessor remoteFilesystemAccessor) Open(targetPath string) (io.ReadCloser, error) {
	return accessor.client.Open(targetPath)
}

func (accessor remoteFilesystemAccessor) Create(targetPath string) (io.WriteCloser, error) {
	return accessor.client.Create(targetPath)
}

func (accessor remoteFilesystemAccessor) MkdirAll(targetPath string) error {
	return accessor.client.MkdirAll(targetPath)
}

func (accessor remoteFilesystemAccessor) Remove(targetPath string) error {
	return accessor.client.Remove(targetPath)
}

func (accessor remoteFilesystemAccessor) RemoveDirectory(targetPath string) error {
	return accessor.client.RemoveDirectory(targetPath)
}

func (accessor remoteFilesystemAccessor) Rename(oldPath string, newPath string) error {
	return accessor.client.Rename(oldPath, newPath)
}

func (accessor remoteFilesystemAccessor) Chtimes(targetPath string, atime time.Time, mtime time.Time) error {
	return accessor.client.Chtimes(targetPath, atime, mtime)
}

func (accessor remoteFilesystemAccessor) Chmod(targetPath string, mode os.FileMode) error {
	return accessor.client.Chmod(targetPath, mode)
}

type transferProgress struct {
	mu                        sync.Mutex
	startedAt                 time.Time
	bytesTotal                int64
	bytesCompleted            int64
	activeItemName            string
	lastEmittedAt             time.Time
	lastEmittedBytesCompleted int64
	lastEmittedItemName       string
}

type transferMetadataOptions struct {
	exclusive           bool
	preserveMtime       bool
	preservePermissions bool
}

type transferPauseController struct {
	mu       sync.Mutex
	paused   bool
	resumeCh chan struct{}
}

func newTransferPauseController() *transferPauseController {
	return &transferPauseController{}
}

func (controller *transferPauseController) Pause() {
	controller.mu.Lock()
	defer controller.mu.Unlock()
	if controller.paused {
		return
	}
	controller.paused = true
	controller.resumeCh = make(chan struct{})
}

func (controller *transferPauseController) Resume() {
	controller.mu.Lock()
	defer controller.mu.Unlock()
	if !controller.paused {
		return
	}
	close(controller.resumeCh)
	controller.paused = false
	controller.resumeCh = nil
}

func (controller *transferPauseController) isPaused() bool {
	controller.mu.Lock()
	defer controller.mu.Unlock()
	return controller.paused
}

func (controller *transferPauseController) Wait(ctx context.Context) error {
	for {
		controller.mu.Lock()
		if !controller.paused {
			controller.mu.Unlock()
			return nil
		}
		resumeCh := controller.resumeCh
		controller.mu.Unlock()

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-resumeCh:
		}
	}
}

type transferCleanupTracker struct {
	mu      sync.Mutex
	paths   map[string]string
	cleanup func(string)
}

func newTransferCleanupTracker(cleanup func(string)) *transferCleanupTracker {
	return &transferCleanupTracker{
		paths:   make(map[string]string),
		cleanup: cleanup,
	}
}

func (tracker *transferCleanupTracker) Add(targetPath string) {
	if targetPath == "" {
		return
	}
	tracker.mu.Lock()
	tracker.paths[targetPath] = targetPath
	tracker.mu.Unlock()
}

func (tracker *transferCleanupTracker) Remove(targetPath string) {
	tracker.mu.Lock()
	delete(tracker.paths, targetPath)
	tracker.mu.Unlock()
}

func (tracker *transferCleanupTracker) CleanupAll() {
	tracker.mu.Lock()
	paths := make([]string, 0, len(tracker.paths))
	for targetPath := range tracker.paths {
		paths = append(paths, targetPath)
	}
	tracker.paths = make(map[string]string)
	tracker.mu.Unlock()

	for _, targetPath := range paths {
		tracker.cleanup(targetPath)
	}
}

type transferError struct {
	Code      string
	Operation string
	Path      string
	ItemName  string
	Detail    string
	Cause     error
}

func (err *transferError) Error() string {
	if err.Detail != "" {
		return err.Detail
	}
	if err.Cause != nil {
		return err.Cause.Error()
	}
	return "sftp transfer failed"
}

func (err *transferError) Unwrap() error {
	return err.Cause
}

func annotateTransferError(operation string, targetPath string, err error) error {
	if err == nil {
		return nil
	}
	var existing *transferError
	if errors.As(err, &existing) {
		next := *existing
		if next.Operation == "" {
			next.Operation = operation
		}
		if next.Path == "" {
			next.Path = targetPath
		}
		if next.Code == "" {
			next.Code = classifyTransferErrorAt(err, targetPath)
		}
		if next.Detail == "" {
			next.Detail = err.Error()
		}
		return &next
	}
	return &transferError{
		Code:      classifyTransferErrorAt(err, targetPath),
		Operation: operation,
		Path:      targetPath,
		Detail:    err.Error(),
		Cause:     err,
	}
}

func annotateTransferItem(err error, itemName string) error {
	if err == nil || itemName == "" {
		return err
	}
	var existing *transferError
	if errors.As(err, &existing) {
		next := *existing
		if next.ItemName == "" {
			next.ItemName = itemName
		}
		return &next
	}
	return &transferError{
		Code:     classifyTransferError(err),
		ItemName: itemName,
		Detail:   err.Error(),
		Cause:    err,
	}
}

// ErrorCode 는 파일 작업(목록·만들기·이름 바꾸기·지우기 등)이 실패한 원인 코드다. 앱은 이것으로 연결이 끊긴 것과 작업만 실패한 것을
// 가른다.
func ErrorCode(err error) string {
	return classifyTransferErrorAt(err)
}

func classifyTransferError(err error) string {
	return classifyTransferErrorAt(err)
}

// classifyTransferErrorAt 은 원인 코드를 고른다. 구조로 드러난 원인(SFTP 상태 코드, OS 오류 번호)을 먼저
// 믿고, 문장은 마지막에 본다 — 그때도 경로(knownPaths 와 경로처럼 생긴 토큰)는 빼고 본다. 경로에 든
// 단어("deepermind" 의 eperm, "timeout" 이라는 폴더)가 원인으로 읽히면 디스크 부족이 권한 문제로 보인다.
func classifyTransferErrorAt(err error, knownPaths ...string) string {
	if err == nil {
		return transferErrorUnknown
	}
	var existing *transferError
	if errors.As(err, &existing) && existing.Code != "" {
		return existing.Code
	}
	var statusErr *sftppkg.StatusError
	if errors.As(err, &statusErr) {
		switch statusErr.Code {
		case 2, 10: // NO_SUCH_FILE, NO_SUCH_PATH
			return transferErrorNotFound
		case 3:
			return transferErrorPermissionDenied
		case 4:
			// 원인 없는 실패다. 서버가 문장에 원인을 적어 주면(pkg/sftp·ProFTPD 는 strerror 를 싣는다) 그것을
			// 쓰고, OpenSSH 처럼 "Failure" 뿐이면 그대로 알린다 — 앱이 "모름" 과 구분할 수 있게.
			if code := classifyTransferErrorText(err, knownPaths); code != "" {
				return code
			}
			return transferErrorFailure
		case 6, 7:
			return transferErrorConnectionLost
		case 8:
			return transferErrorOperationUnsupported
		case 11:
			return transferErrorDestinationExists
		case 12: // WRITE_PROTECT
			return transferErrorReadOnly
		case 14, 15: // NO_SPACE_ON_FILESYSTEM, QUOTA_EXCEEDED
			return transferErrorNoSpace
		case 19:
			return transferErrorNotADirectory
		case 24:
			return transferErrorIsADirectory
		default:
			return transferErrorUnknown
		}
	}
	// pkg/sftp 는 연결을 잃으면 상태 패킷 없이 이 값을 준다.
	if errors.Is(err, sftppkg.ErrSSHFxConnectionLost) || errors.Is(err, sftppkg.ErrSSHFxNoConnection) {
		return transferErrorConnectionLost
	}
	// 연결이 닫히는 순간에 보내던 요청은 그 값 대신 EOF 나 "닫힌 연결" 로 끝난다.
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) {
		return transferErrorConnectionLost
	}
	if errors.Is(err, sftppkg.ErrSSHFxOpUnsupported) {
		return transferErrorOperationUnsupported
	}
	if errors.Is(err, os.ErrNotExist) {
		return transferErrorNotFound
	}
	if errors.Is(err, os.ErrPermission) {
		return transferErrorPermissionDenied
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if code := errnoTransferCode(errno); code != "" {
			return code
		}
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return transferErrorOperationUnsupported
	}
	if code := classifyTransferErrorText(err, knownPaths); code != "" {
		return code
	}
	return transferErrorUnknown
}

// errnoTransferCode 는 OS 오류 번호로 원인을 가른다. 없음·권한은 앞에서 os.ErrNotExist·ErrPermission 으로
// 이미 걸렀다(윈도우의 같은 뜻 번호도 그쪽이 함께 받는다). 윈도우에서 아래 이름들은 Go 가 지어낸 값이라
// 실제 오류와는 맞지 않는다 — 그쪽은 문장 판정이 받는다.
func errnoTransferCode(errno syscall.Errno) string {
	switch errno {
	case syscall.EEXIST:
		return transferErrorDestinationExists
	case syscall.ENOTDIR:
		return transferErrorNotADirectory
	case syscall.EISDIR:
		return transferErrorIsADirectory
	case syscall.EROFS:
		return transferErrorReadOnly
	case syscall.ENOSPC, syscall.EDQUOT:
		return transferErrorNoSpace
	case syscall.ETIMEDOUT:
		return transferErrorTimeout
	case syscall.ECONNRESET, syscall.ECONNABORTED, syscall.EPIPE:
		return transferErrorConnectionLost
	default:
		return ""
	}
}

// transferErrorPhrases 는 구조로 원인을 알 수 없을 때 보는 문장이다(경로를 뺀 뒤 소문자로 본다).
var transferErrorPhrases = []struct {
	code    string
	phrases []string
}{
	{transferErrorPermissionDenied, []string{"permission denied", "access is denied", "operation not permitted", "ssh_fx_permission_denied"}},
	{transferErrorNotFound, []string{"no such file", "does not exist", "file not found", "path not found", "cannot find the", "ssh_fx_no_such_file"}},
	{transferErrorDestinationExists, []string{"file exists", "already exists"}},
	{transferErrorNotADirectory, []string{"not a directory"}},
	{transferErrorIsADirectory, []string{"is a directory"}},
	{transferErrorReadOnly, []string{"read-only file system", "write protected"}},
	{transferErrorNoSpace, []string{"no space left", "not enough space", "disk full", "quota exceeded"}},
	{transferErrorOperationUnsupported, []string{"operation unsupported", "not supported", "ssh_fx_op_unsupported"}},
	// "connection aborted" 는 tailnet 경유 전송이 끊길 때 gvisor netstack 이 주는 문구다.
	{transferErrorConnectionLost, []string{"connection lost", "no connection", "connection reset", "connection aborted", "use of closed network connection", "broken pipe"}},
	{transferErrorTimeout, []string{"timed out", "i/o timeout", "deadline exceeded"}},
}

// errnoNameToken 은 문장에 그대로 적힌 errno 이름이다. 대소문자를 가리고 단어로만 본다.
var errnoNameToken = regexp.MustCompile(`\b(EACCES|EPERM|ENOENT|EEXIST|ENOTDIR|EISDIR|EROFS|ENOSPC|EDQUOT|ETIMEDOUT)\b`)

var errnoNameCodes = map[string]string{
	"EACCES":    transferErrorPermissionDenied,
	"EPERM":     transferErrorPermissionDenied,
	"ENOENT":    transferErrorNotFound,
	"EEXIST":    transferErrorDestinationExists,
	"ENOTDIR":   transferErrorNotADirectory,
	"EISDIR":    transferErrorIsADirectory,
	"EROFS":     transferErrorReadOnly,
	"ENOSPC":    transferErrorNoSpace,
	"EDQUOT":    transferErrorNoSpace,
	"ETIMEDOUT": transferErrorTimeout,
}

// pathLikeToken 은 문장 속 경로처럼 생긴 토큰이다("/" 나 "C:\" 로 시작한다).
var pathLikeToken = regexp.MustCompile(`(^|[\s"'(=\[])(?:[A-Za-z]:)?[\\/][^\s"')\]]*`)

// classifyTransferErrorText 는 경로를 뺀 문장으로 원인을 본다. 모르면 빈 문자열이다.
func classifyTransferErrorText(err error, knownPaths []string) string {
	text := transferErrorTextWithoutPaths(err, knownPaths)
	if name := errnoNameToken.FindString(text); name != "" {
		return errnoNameCodes[name]
	}
	lowered := strings.ToLower(text)
	for _, rule := range transferErrorPhrases {
		for _, phrase := range rule.phrases {
			if strings.Contains(lowered, phrase) {
				return rule.code
			}
		}
	}
	return ""
}

// transferErrorTextWithoutPaths 는 오류 문장에서 경로를 뺀다. 아는 경로(공백이 든 것 포함)를 먼저 지우고,
// 남은 경로처럼 생긴 토큰을 지운다.
func transferErrorTextWithoutPaths(err error, knownPaths []string) string {
	text := err.Error()
	paths := append([]string{}, knownPaths...)
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		paths = append(paths, pathErr.Path)
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		paths = append(paths, linkErr.Old, linkErr.New)
	}
	var existing *transferError
	if errors.As(err, &existing) {
		paths = append(paths, existing.Path)
	}
	for _, known := range paths {
		// 한 글자짜리("/")나 구분자 없는 이름은 지우지 않는다 — 문장 전체가 지워진다.
		if len(known) > 1 && strings.ContainsAny(known, `/\`) {
			text = strings.ReplaceAll(text, known, " ")
		}
	}
	return pathLikeToken.ReplaceAllString(text, "$1")
}

// requireRegularFile 은 덮어쓰지 않는 전송(MCP)이 일반 파일만 옮긴다는 것을 원인과 함께 알린다.
func requireRegularFile(info os.FileInfo, sourcePath string) error {
	mode := info.Mode()
	switch {
	case mode.IsRegular():
		return nil
	case info.IsDir():
		return &transferError{
			Code:      transferErrorIsADirectory,
			Operation: "source_stat",
			Path:      sourcePath,
			Detail:    "source is a directory; only regular files can be transferred",
		}
	default:
		kind := "special file"
		switch {
		case mode&os.ModeNamedPipe != 0:
			kind = "named pipe"
		case mode&os.ModeSocket != 0:
			kind = "socket"
		case mode&os.ModeDevice != 0:
			kind = "device"
		}
		return &transferError{
			Code:      transferErrorNotAFile,
			Operation: "source_stat",
			Path:      sourcePath,
			Detail:    "source is a " + kind + "; only regular files can be transferred",
		}
	}
}

// annotatedCloser 는 닫기 실패에도 어느 쪽(source/target)인지 붙인다.
type annotatedCloser struct {
	io.Closer
	operation string
	path      string
}

func (closer annotatedCloser) Close() error {
	return annotateTransferError(closer.operation, closer.path, closer.Closer.Close())
}

func newTransferProgress(now time.Time) *transferProgress {
	return &transferProgress{
		startedAt: now,
	}
}

func (progress *transferProgress) addBytesCompleted(bytes int64) {
	progress.mu.Lock()
	progress.bytesCompleted += bytes
	progress.mu.Unlock()
}

func (progress *transferProgress) completed() int64 {
	progress.mu.Lock()
	defer progress.mu.Unlock()
	return progress.bytesCompleted
}

func (progress *transferProgress) nextSnapshot(
	now time.Time,
	status string,
	activeItemName string,
	message string,
	force bool,
) (protocol.SFTPTransferProgressPayload, bool) {
	progress.mu.Lock()
	defer progress.mu.Unlock()

	if activeItemName == "" {
		activeItemName = progress.activeItemName
	} else {
		progress.activeItemName = activeItemName
	}

	if status == "running" && !force && !progress.lastEmittedAt.IsZero() {
		if now.Sub(progress.lastEmittedAt) < transferProgressEmitInterval &&
			activeItemName == progress.lastEmittedItemName {
			return protocol.SFTPTransferProgressPayload{}, false
		}
	}

	speed := 0.0
	etaSeconds := int64(0)
	if !progress.lastEmittedAt.IsZero() {
		elapsedSeconds := now.Sub(progress.lastEmittedAt).Seconds()
		if elapsedSeconds > 0 {
			deltaBytes := progress.bytesCompleted - progress.lastEmittedBytesCompleted
			if deltaBytes < 0 {
				deltaBytes = 0
			}
			speed = float64(deltaBytes) / elapsedSeconds
		}
	}
	if speed > 0 && progress.bytesCompleted < progress.bytesTotal {
		etaSeconds = int64(float64(progress.bytesTotal-progress.bytesCompleted) / speed)
	}

	progress.lastEmittedAt = now
	progress.lastEmittedBytesCompleted = progress.bytesCompleted
	progress.lastEmittedItemName = activeItemName

	return protocol.SFTPTransferProgressPayload{
		Status:              status,
		BytesTotal:          progress.bytesTotal,
		BytesCompleted:      progress.bytesCompleted,
		ActiveItemName:      activeItemName,
		SpeedBytesPerSecond: speed,
		ETASeconds:          etaSeconds,
		Message:             message,
	}, true
}

type transferProgressReporter struct {
	jobID    string
	progress *transferProgress
	emit     func(protocol.Event)
	now      func() time.Time
}

func newTransferProgressReporter(
	jobID string,
	progress *transferProgress,
	emit func(protocol.Event),
	now func() time.Time,
) *transferProgressReporter {
	return &transferProgressReporter{
		jobID:    jobID,
		progress: progress,
		emit:     emit,
		now:      now,
	}
}

func (reporter *transferProgressReporter) emitRunning(
	activeItemName string,
	message string,
	force bool,
) {
	payload, shouldEmit := reporter.progress.nextSnapshot(
		reporter.now(),
		"running",
		activeItemName,
		message,
		force,
	)
	if !shouldEmit {
		return
	}
	reporter.emit(protocol.Event{
		Type:    protocol.EventSFTPTransferProgress,
		JobID:   reporter.jobID,
		Payload: payload,
	})
}

func (reporter *transferProgressReporter) emitPaused(
	activeItemName string,
	message string,
) {
	payload, _ := reporter.progress.nextSnapshot(
		reporter.now(),
		"paused",
		activeItemName,
		message,
		true,
	)
	reporter.emit(protocol.Event{
		Type:    protocol.EventSFTPTransferProgress,
		JobID:   reporter.jobID,
		Payload: payload,
	})
}

func (reporter *transferProgressReporter) emitPartialPath(
	activeItemName string,
	partialPath string,
) {
	payload, _ := reporter.progress.nextSnapshot(
		reporter.now(),
		"running",
		activeItemName,
		"",
		true,
	)
	payload.PartialPath = partialPath
	reporter.emit(protocol.Event{
		Type:    protocol.EventSFTPTransferProgress,
		JobID:   reporter.jobID,
		Payload: payload,
	})
}

func (reporter *transferProgressReporter) emitTerminal(
	eventType protocol.EventType,
	status string,
	activeItemName string,
	message string,
) {
	payload, _ := reporter.progress.nextSnapshot(
		reporter.now(),
		status,
		activeItemName,
		message,
		true,
	)
	reporter.emit(protocol.Event{
		Type:    eventType,
		JobID:   reporter.jobID,
		Payload: payload,
	})
}

func (reporter *transferProgressReporter) recordTransferredBytes(bytes int64) {
	if bytes <= 0 {
		return
	}
	reporter.progress.addBytesCompleted(bytes)
	reporter.emitRunning("", "", false)
}

type concurrentReaderFrom interface {
	ReadFromWithConcurrency(r io.Reader, concurrency int) (int64, error)
}

type truncater interface {
	Truncate(size int64) error
}

type countingReader struct {
	reader         io.Reader
	onRead         func(int64)
	errorOperation string
	errorPath      string
}

func (reader *countingReader) Read(buffer []byte) (int, error) {
	readBytes, err := reader.reader.Read(buffer)
	if readBytes > 0 && reader.onRead != nil {
		reader.onRead(int64(readBytes))
	}
	if err != nil && !errors.Is(err, io.EOF) && reader.errorOperation != "" {
		return readBytes, annotateTransferError(reader.errorOperation, reader.errorPath, err)
	}
	return readBytes, err
}

type countingWriter struct {
	writer         io.Writer
	onWrite        func(int64)
	errorOperation string
	errorPath      string
}

func (writer *countingWriter) Write(buffer []byte) (int, error) {
	writtenBytes, err := writer.writer.Write(buffer)
	if writtenBytes > 0 && writer.onWrite != nil {
		writer.onWrite(int64(writtenBytes))
	}
	if err != nil && writer.errorOperation != "" {
		return writtenBytes, annotateTransferError(writer.errorOperation, writer.errorPath, err)
	}
	return writtenBytes, err
}

type transferStreamCloser struct {
	err     error
	once    sync.Once
	closers []io.Closer
}

func newTransferStreamCloser(closers ...io.Closer) *transferStreamCloser {
	return &transferStreamCloser{closers: closers}
}

func (closer *transferStreamCloser) Close() {
	closer.once.Do(func() {
		for _, handle := range closer.closers {
			if handle != nil {
				closer.err = errors.Join(closer.err, handle.Close())
			}
		}
	})
}

func watchTransferCancellation(
	ctx context.Context,
	closer *transferStreamCloser,
) func() {
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			closer.Close()
		case <-done:
		}
	}()
	return func() {
		close(done)
	}
}

func calculateTotalSize(ctx context.Context, accessor filesystemAccessor, targetPath string) (int64, error) {
	select {
	case <-ctx.Done():
		return 0, ctx.Err()
	default:
	}

	info, err := accessor.Stat(targetPath)
	if err != nil {
		return 0, annotateTransferError("source_stat", targetPath, err)
	}
	if !info.IsDir() {
		return info.Size(), nil
	}

	entries, err := accessor.ReadDir(targetPath)
	if err != nil {
		return 0, annotateTransferError("source_list", targetPath, err)
	}

	total := int64(0)
	for _, entry := range entries {
		size, err := calculateTotalSize(ctx, accessor, accessor.Join(targetPath, entry.Name()))
		if err != nil {
			return 0, err
		}
		total += size
	}
	return total, nil
}

func prepareDestination(
	targetFS filesystemAccessor,
	sourceInfo os.FileInfo,
	targetPath string,
	conflictResolution string,
) (string, bool, bool, bool, error) {
	existing, err := targetFS.Stat(targetPath)
	if err != nil {
		if isNotExist(err) {
			return targetPath, false, false, false, nil
		}
		return "", false, false, false, annotateTransferError("target_stat", targetPath, err)
	}

	switch conflictResolution {
	case "exclusive":
		return "", false, false, false, &transferError{
			Code:      transferErrorDestinationExists,
			Operation: "target_stat",
			Path:      targetPath,
			Detail:    "destination already exists",
		}
	case "skip":
		return targetPath, true, false, false, nil
	case "keepBoth":
		uniquePath, err := nextUniquePath(targetFS, targetPath)
		if err != nil {
			return "", false, false, false, annotateTransferError("target_stat", targetPath, err)
		}
		return uniquePath, false, false, false, nil
	case "overwrite", "":
		if sourceInfo.IsDir() && existing.IsDir() {
			return targetPath, false, true, false, nil
		}
		if !sourceInfo.IsDir() {
			return targetPath, false, false, true, nil
		}
		if err := removePath(targetFS, targetPath); err != nil {
			return "", false, false, false, annotateTransferError("target_remove", targetPath, err)
		}
		return targetPath, false, false, false, nil
	default:
		return "", false, false, false, fmt.Errorf("unsupported conflict resolution: %s", conflictResolution)
	}
}

func nextUniquePath(targetFS filesystemAccessor, targetPath string) (string, error) {
	parentDir := targetFS.Dir(targetPath)
	baseName := targetFS.Base(targetPath)

	rootName := baseName
	extension := ""
	if dotIndex := strings.LastIndex(baseName, "."); dotIndex > 0 {
		rootName = baseName[:dotIndex]
		extension = baseName[dotIndex:]
	}

	for index := 1; index < 1000; index++ {
		suffix := " copy"
		if index > 1 {
			suffix = fmt.Sprintf(" copy %d", index)
		}
		candidate := targetFS.Join(parentDir, rootName+suffix+extension)
		if _, err := targetFS.Stat(candidate); isNotExist(err) {
			return candidate, nil
		} else if err != nil {
			return "", err
		}
	}

	return "", fmt.Errorf("failed to derive a unique name for %s", targetPath)
}

func removePath(accessor filesystemAccessor, targetPath string) error {
	info, err := accessor.Stat(targetPath)
	if err != nil {
		if isNotExist(err) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return accessor.Remove(targetPath)
	}

	entries, err := accessor.ReadDir(targetPath)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := removePath(accessor, accessor.Join(targetPath, entry.Name())); err != nil {
			return err
		}
	}
	return accessor.RemoveDirectory(targetPath)
}

func copyFileWithProgress(
	ctx context.Context,
	sourceFS filesystemAccessor,
	targetFS filesystemAccessor,
	sourcePath string,
	targetPath string,
	jobID string,
	pauseController *transferPauseController,
	metadata transferMetadataOptions,
	sourceInfo os.FileInfo,
	replaceExisting bool,
	cleanupTracker *transferCleanupTracker,
	reporter *transferProgressReporter,
) error {
	if err := targetFS.MkdirAll(targetFS.Dir(targetPath)); err != nil {
		return annotateTransferError("target_mkdir", targetFS.Dir(targetPath), err)
	}
	if err := pauseController.Wait(ctx); err != nil {
		return err
	}

	sourceFile, err := sourceFS.Open(sourcePath)
	if err != nil {
		return annotateTransferError("source_open", sourcePath, err)
	}

	partialPath := buildPartialTransferPath(targetFS, targetPath, jobID)
	if partialPath == "" || partialPath == targetPath {
		partialPath = targetPath
	}
	if !metadata.exclusive && partialPath != targetPath {
		_ = targetFS.Remove(partialPath)
		cleanupTracker.Add(partialPath)
		reporter.emitPartialPath(sourceFS.Base(sourcePath), partialPath)
	}

	var targetFile io.WriteCloser
	if metadata.exclusive {
		if partialPath == targetPath {
			sourceFile.Close()
			return errors.New("invalid temporary path")
		}
		for attempt := 0; attempt < 4; attempt++ {
			if attempt != 0 {
				var nonce [12]byte
				if _, err = rand.Read(nonce[:]); err != nil {
					break
				}
				partialPath = buildPartialTransferPath(targetFS, targetPath, fmt.Sprintf("%s-%x", jobID, nonce))
			}
			switch target := targetFS.(type) {
			case localFilesystemAccessor:
				targetFile, err = os.OpenFile(partialPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			case remoteFilesystemAccessor:
				targetFile, err = target.client.OpenFile(partialPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY)
			default:
				err = errors.ErrUnsupported
			}

			if err == nil {
				break
			}
			if _, statErr := targetFS.Stat(partialPath); statErr != nil {
				break
			}
		}
		if err == nil {
			cleanupTracker.Add(partialPath)
			reporter.emitPartialPath(sourceFS.Base(sourcePath), partialPath)
			defer func() { _ = targetFS.Remove(partialPath); cleanupTracker.Remove(partialPath) }()
		}
	} else {
		targetFile, err = targetFS.Create(partialPath)
	}
	if err != nil {
		_ = sourceFile.Close()
		return annotateTransferError("target_create", partialPath, err)
	}

	closer := newTransferStreamCloser(
		annotatedCloser{Closer: sourceFile, operation: "source_close", path: sourcePath},
		annotatedCloser{Closer: targetFile, operation: "target_close", path: partialPath},
	)
	defer closer.Close()

	stopCancellationWatcher := watchTransferCancellation(ctx, closer)
	defer stopCancellationWatcher()

	if err := transferFileContentsWithControl(
		ctx,
		sourceFile,
		targetFile,
		pauseController,
		reporter,
		sourcePath,
		partialPath,
	); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !metadata.exclusive && partialPath != targetPath {
			_ = targetFS.Remove(partialPath)
			cleanupTracker.Remove(partialPath)
		}
		return annotateTransferError("target_write", partialPath, err)
	}
	if ctx.Err() != nil {
		if !metadata.exclusive && partialPath != targetPath {
			_ = targetFS.Remove(partialPath)
			cleanupTracker.Remove(partialPath)
		}
		return ctx.Err()
	}
	closer.Close()
	if metadata.exclusive && closer.err != nil {
		return closer.err
	}

	metadataErr := applyTransferMetadata(targetFS, partialPath, sourceInfo, metadata)
	if metadataErr != nil && metadata.preservePermissions {
		// Metadata preservation is best-effort. Keep the transferred file and
		// surface the path in the detail message if a future caller wants it.
		_ = metadataErr
	}

	if partialPath == targetPath {
		return nil
	}
	if metadata.exclusive {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return publishExclusive(targetFS, partialPath, targetPath)
	}
	if replaceExisting {
		if err := removePath(targetFS, targetPath); err != nil {
			return annotateTransferError("target_remove", targetPath, err)
		}
	}
	if err := targetFS.Rename(partialPath, targetPath); err != nil {
		return annotateTransferError("target_rename", targetPath, err)
	}
	cleanupTracker.Remove(partialPath)
	return nil
}

func buildPartialTransferPath(targetFS filesystemAccessor, targetPath string, jobID string) string {
	baseName := targetFS.Base(targetPath)
	if baseName == "" || baseName == "." || baseName == "/" {
		return ""
	}
	suffix := sanitizePartialTransferID(jobID)
	if suffix == "" {
		suffix = "unknown"
	}
	return targetFS.Join(targetFS.Dir(targetPath), "."+baseName+".dolgate-partial."+suffix)
}

func sanitizePartialTransferID(value string) string {
	var builder strings.Builder
	for _, r := range value {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			builder.WriteRune(r)
		}
	}
	return builder.String()
}

func applyTransferMetadata(
	targetFS filesystemAccessor,
	targetPath string,
	sourceInfo os.FileInfo,
	options transferMetadataOptions,
) error {
	if options.preservePermissions {
		if err := targetFS.Chmod(targetPath, sourceInfo.Mode().Perm()); err != nil {
			return annotateTransferError("target_chmod", targetPath, err)
		}
	}
	if options.preserveMtime {
		modTime := sourceInfo.ModTime()
		if err := targetFS.Chtimes(targetPath, modTime, modTime); err != nil {
			return annotateTransferError("target_chtime", targetPath, err)
		}
	}
	return nil
}

func transferFileContentsWithControl(
	ctx context.Context,
	sourceFile io.ReadCloser,
	targetFile io.WriteCloser,
	pauseController *transferPauseController,
	reporter *transferProgressReporter,
	sourcePath string,
	targetPath string,
) error {
	buffer := make([]byte, transferFallbackBufferSize)
	for {
		if err := pauseController.Wait(ctx); err != nil {
			return err
		}
		readBytes, readErr := sourceFile.Read(buffer)
		if readBytes > 0 {
			if err := pauseController.Wait(ctx); err != nil {
				return err
			}
			writtenBytes, writeErr := targetFile.Write(buffer[:readBytes])
			if writtenBytes > 0 {
				reporter.recordTransferredBytes(int64(writtenBytes))
			}
			if writeErr != nil {
				return annotateTransferError("target_write", targetPath, writeErr)
			}
			if writtenBytes != readBytes {
				return annotateTransferError("target_write", targetPath, io.ErrShortWrite)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return annotateTransferError("source_read", sourcePath, readErr)
		}
	}
}

func transferFileContents(
	sourceFile io.ReadCloser,
	targetFile io.WriteCloser,
	reporter *transferProgressReporter,
	sourcePath string,
	targetPath string,
) error {
	if concurrentTarget, ok := targetFile.(concurrentReaderFrom); ok {
		writtenBytes, err := concurrentTarget.ReadFromWithConcurrency(
			&countingReader{
				reader:         sourceFile,
				onRead:         reporter.recordTransferredBytes,
				errorOperation: "source_read",
				errorPath:      sourcePath,
			},
			transferConcurrentRequestsPerFile,
		)
		if err != nil {
			if truncatableTarget, ok := targetFile.(truncater); ok && writtenBytes >= 0 {
				_ = truncatableTarget.Truncate(writtenBytes)
			}
			return err
		}
		return nil
	}

	progressWriter := &countingWriter{
		writer:         targetFile,
		onWrite:        reporter.recordTransferredBytes,
		errorOperation: "target_write",
		errorPath:      targetPath,
	}

	if writerToSource, ok := sourceFile.(io.WriterTo); ok {
		_, err := writerToSource.WriteTo(progressWriter)
		return annotateTransferError("source_read", sourcePath, err)
	}

	progressReader := &countingReader{
		reader:         sourceFile,
		errorOperation: "source_read",
		errorPath:      sourcePath,
	}

	_, err := io.CopyBuffer(
		progressWriter,
		progressReader,
		make([]byte, transferFallbackBufferSize),
	)
	return err
}

func isNotExist(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, os.ErrNotExist) || os.IsNotExist(err)
}

// publishExclusive 는 임시 파일을 최종 이름에 하드 링크로 건다(로컬 link(2), 원격 hardlink@openssh.com).
// 이름이 이미 있으면 링크가 실패하므로 덮어쓰지 않는다.
// Never fall back to Rename: some SFTP servers replace an existing file.
func publishExclusive(target filesystemAccessor, src, dst string) error {
	var err error
	switch fs := target.(type) {
	case localFilesystemAccessor:
		err = os.Link(src, dst)
	case remoteFilesystemAccessor:
		err = fs.client.Link(src, dst)
	default:
		err = errors.ErrUnsupported
	}
	if err == nil {
		return nil
	}
	if _, statErr := target.Stat(dst); statErr == nil {
		return &transferError{
			Code:      transferErrorDestinationExists,
			Operation: "target_link",
			Path:      dst,
			Detail:    "destination already exists",
			Cause:     err,
		}
	}
	return &transferError{
		Code:      linkFailureCode(err, src, dst),
		Operation: "target_link",
		Path:      dst,
		Detail:    err.Error(),
		Cause:     err,
	}
}

// linkFailureCode 는 대상이 없는데 링크가 실패한 원인이다. 임시 파일은 방금 같은 폴더에 만들었으니 쓰기
// 권한은 있다 — 링크만 거절됐다면 하드 링크를 쓸 수 없는 곳이다(로컬 FAT·exFAT 의 EPERM·ENOTSUP, OpenSSH 는
// link() 의 EPERM 을 PERMISSION_DENIED 로, 그 밖의 거절을 FAILURE 로 보낸다). 끊김·공간 부족 같은 원인은 그대로 둔다.
func linkFailureCode(err error, src, dst string) string {
	code := classifyTransferErrorAt(err, src, dst)
	switch code {
	case transferErrorPermissionDenied, transferErrorFailure, transferErrorUnknown:
		return transferErrorOperationUnsupported
	default:
		return code
	}
}
