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
	"unicode/utf8"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/sftpclient"
)

const (
	transferConcurrentRequestsPerFile = sftpclient.ConcurrentRequestsPerFile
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
	transferErrorIntoItself        = "into_itself"
)

type filesystemAccessor interface {
	Join(base string, elem ...string) string
	Dir(targetPath string) string
	Base(targetPath string) string
	Stat(targetPath string) (os.FileInfo, error)
	// Lstat 은 링크면 가리키는 것이 아니라 링크 자신을 본다.
	Lstat(targetPath string) (os.FileInfo, error)
	ReadDir(targetPath string) ([]os.FileInfo, error)
	Open(targetPath string) (io.ReadCloser, error)
	Create(targetPath string) (io.WriteCloser, error)
	MkdirAll(targetPath string) error
	Remove(targetPath string) error
	RemoveDirectory(targetPath string) error
	Rename(oldPath string, newPath string) error
	// Replace 는 이미 있는 newPath 를 oldPath 로 한 번에 바꾼다.
	Replace(oldPath string, newPath string) error
	Chown(targetPath string, uid int, gid int) error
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

func (localFilesystemAccessor) Lstat(targetPath string) (os.FileInfo, error) {
	return os.Lstat(targetPath)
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

func (localFilesystemAccessor) Replace(oldPath string, newPath string) error {
	return os.Rename(oldPath, newPath)
}

func (localFilesystemAccessor) Chown(targetPath string, uid int, gid int) error {
	return os.Chown(targetPath, uid, gid)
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

func (accessor remoteFilesystemAccessor) Lstat(targetPath string) (os.FileInfo, error) {
	return accessor.client.Lstat(targetPath)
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

func (accessor remoteFilesystemAccessor) Replace(oldPath string, newPath string) error {
	return accessor.client.PosixRename(oldPath, newPath)
}

func (accessor remoteFilesystemAccessor) Chown(targetPath string, uid int, gid int) error {
	return accessor.client.Chown(targetPath, uid, gid)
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
	exclusive bool
	// writeInPlace 는 바꿔치기할 수 없는 파일에 바로 써도 되는지다. 올리기·받기만 된다 — 같은 쪽끼리 복사할 때는 대상이 원본과 같은
	// 파일일 수 있고, 그러면 쓰려고 비우는 순간 원본이 사라진다.
	writeInPlace        bool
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

// transferCleanupTracker 는 아직 이름을 바꾸지 않은 임시 파일이다. 전송이 끝날 때 지운다.
type transferCleanupTracker struct {
	mu      sync.Mutex
	paths   map[string]struct{}
	cleanup func(string) error
}

func newTransferCleanupTracker(cleanup func(string) error) *transferCleanupTracker {
	return &transferCleanupTracker{
		paths:   make(map[string]struct{}),
		cleanup: cleanup,
	}
}

func (tracker *transferCleanupTracker) Add(targetPath string) {
	if targetPath == "" {
		return
	}
	tracker.mu.Lock()
	tracker.paths[targetPath] = struct{}{}
	tracker.mu.Unlock()
}

// Forget 은 이제 임시 파일이 아닌 것을 뺀다.
func (tracker *transferCleanupTracker) Forget(targetPath string) {
	tracker.mu.Lock()
	delete(tracker.paths, targetPath)
	tracker.mu.Unlock()
}

// Clean 은 임시 파일 하나를 지운다. 연결이 끊겨 지우지 못한 것은 남겨 두고 Left 가 알려 준다.
func (tracker *transferCleanupTracker) Clean(targetPath string) {
	if err := tracker.cleanup(targetPath); err == nil || isNotExist(err) {
		tracker.Forget(targetPath)
	}
}

func (tracker *transferCleanupTracker) CleanupAll() {
	tracker.mu.Lock()
	paths := make([]string, 0, len(tracker.paths))
	for targetPath := range tracker.paths {
		paths = append(paths, targetPath)
	}
	tracker.mu.Unlock()

	for _, targetPath := range paths {
		tracker.Clean(targetPath)
	}
}

// Left 는 지우지 못하고 남은 임시 파일이다. 한 번에 한 파일씩 옮기므로 많아야 하나다.
func (tracker *transferCleanupTracker) Left() string {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	for targetPath := range tracker.paths {
		return targetPath
	}
	return ""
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
	// failed 가 있으면 닫다가 난 오류를 거기에도 적는다.
	failed *error
}

func (closer annotatedCloser) Close() error {
	err := annotateTransferError(closer.operation, closer.path, closer.Closer.Close())
	if closer.failed != nil {
		*closer.failed = err
	}
	return err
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

const (
	transferSmallestStep = 128 * 1024
	transferLargestStep  = 1024 * 1024
)

// transferPace 는 한 번에 옮기는 양이다. 진행률은 그만큼 옮길 때마다 오른다 — 느린 연결에서 크게 옮기면 몇 초씩 멈춘 것처럼 보이고, 먼
// 서버와 작게 옮기면 답을 기다리느라 느리다. 옮기는 데 걸린 시간을 보고 맞추며, 전송 하나의 파일들이 함께 쓴다.
type transferPace struct {
	step   int
	buffer []byte
}

func newTransferPace() *transferPace {
	return &transferPace{step: transferSmallestStep}
}

func (pace *transferPace) next() []byte {
	if len(pace.buffer) < pace.step {
		pace.buffer = make([]byte, pace.step)
	}
	return pace.buffer[:pace.step]
}

// took 은 한 번 옮기는 데 걸린 시간으로 다음 양을 정한다.
func (pace *transferPace) took(elapsed time.Duration) {
	switch {
	case elapsed < time.Second:
		pace.step = min(pace.step*2, transferLargestStep)
	case elapsed > 2*time.Second:
		pace.step = max(pace.step/2, transferSmallestStep)
	}
}

type transferProgressReporter struct {
	jobID    string
	progress *transferProgress
	pace     *transferPace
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
		pace:     newTransferPace(),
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
) (nextPath string, skip bool, mergeIntoExistingDir bool, replaced os.FileInfo, err error) {
	existing, err := targetFS.Stat(targetPath)
	if err != nil {
		if isNotExist(err) {
			return targetPath, false, false, nil, nil
		}
		return "", false, false, nil, annotateTransferError("target_stat", targetPath, err)
	}

	switch conflictResolution {
	case "exclusive":
		return "", false, false, nil, &transferError{
			Code:      transferErrorDestinationExists,
			Operation: "target_stat",
			Path:      targetPath,
			Detail:    "destination already exists",
		}
	case "skip":
		return targetPath, true, false, nil, nil
	case "keepBoth":
		uniquePath, err := nextUniquePath(targetFS, targetPath)
		if err != nil {
			return "", false, false, nil, annotateTransferError("target_stat", targetPath, err)
		}
		return uniquePath, false, false, nil, nil
	case "overwrite", "":
		if sourceInfo.IsDir() && existing.IsDir() {
			return targetPath, false, true, nil, nil
		}
		if !sourceInfo.IsDir() {
			return targetPath, false, false, existing, nil
		}
		if err := removePath(targetFS, targetPath); err != nil && !isNotExist(err) {
			return "", false, false, nil, annotateTransferError("target_remove", targetPath, err)
		}
		return targetPath, false, false, nil, nil
	default:
		return "", false, false, nil, fmt.Errorf("unsupported conflict resolution: %s", conflictResolution)
	}
}

// isInside 는 targetPath 가 folder 안에 있는지다. 폴더를 자기 안에 복사하면 방금 만든 것까지 다시 복사해 끝나지 않는다.
func isInside(fs filesystemAccessor, folder string, targetPath string) bool {
	folder = fs.Join(folder)
	current := fs.Join(targetPath)
	for {
		parent := fs.Dir(current)
		if parent == current {
			return false
		}
		if parent == folder {
			return true
		}
		current = parent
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

func isLink(accessor filesystemAccessor, targetPath string) bool {
	info, err := accessor.Lstat(targetPath)
	return err == nil && info.Mode()&os.ModeSymlink != 0
}

// removePath 는 파일이나 폴더를 안에 든 것까지 지운다. 링크는 링크만 지운다 — 링크가 가리키는 폴더로 들어가면 지우라고 한 적 없는
// 파일까지 지운다.
func removePath(accessor filesystemAccessor, targetPath string) error {
	info, err := accessor.Lstat(targetPath)
	if err != nil {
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
	replaced os.FileInfo,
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

	replacesFile := replaced != nil && !replaced.IsDir()
	writeInPlace := replacesFile && metadata.writeInPlace
	partialPath := buildPartialTransferPath(targetFS, targetPath, jobID)
	// 링크를 바꿔치기하면 링크가 사라지고 가리키던 파일은 옛 내용으로 남는다. 링크를 따라 그 파일에 바로 쓴다.
	if partialPath == "" || writeInPlace && isLink(targetFS, targetPath) {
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
			defer func() { _ = targetFS.Remove(partialPath); cleanupTracker.Forget(partialPath) }()
		}
	} else {
		targetFile, err = targetFS.Create(partialPath)
		if err != nil && writeInPlace && classifyTransferError(err) == transferErrorPermissionDenied {
			// 파일은 고칠 수 있지만 그 폴더에 새 파일을 만들 수는 없다. 바꿔치기할 자리가 없으니 그 파일에 바로 쓴다.
			cleanupTracker.Forget(partialPath)
			partialPath = targetPath
			targetFile, err = targetFS.Create(partialPath)
		}
	}
	if err != nil {
		_ = sourceFile.Close()
		return annotateTransferError("target_create", partialPath, err)
	}
	if replacesFile && partialPath != targetPath {
		keepReplacedAttributes(targetFS, partialPath, replaced)
	}

	var targetCloseErr error
	closer := newTransferStreamCloser(
		annotatedCloser{Closer: sourceFile, operation: "source_close", path: sourcePath},
		annotatedCloser{Closer: targetFile, operation: "target_close", path: partialPath, failed: &targetCloseErr},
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
			cleanupTracker.Clean(partialPath)
		}
		return annotateTransferError("target_write", partialPath, err)
	}
	if ctx.Err() != nil {
		if !metadata.exclusive && partialPath != targetPath {
			cleanupTracker.Clean(partialPath)
		}
		return ctx.Err()
	}
	closer.Close()
	if metadata.exclusive && closer.err != nil {
		return closer.err
	}
	// 닫을 때에야 디스크가 찼다고 알리는 서버가 있다. 다 쓰지 못한 파일로 원래 파일을 바꾸지 않는다.
	if targetCloseErr != nil {
		if partialPath != targetPath {
			cleanupTracker.Clean(partialPath)
		}
		return targetCloseErr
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
	if replaced != nil {
		if err := replaceWithPartial(targetFS, cleanupTracker, partialPath, targetPath, replaced); err != nil {
			return err
		}
	} else if err := targetFS.Rename(partialPath, targetPath); err != nil {
		return annotateTransferError("target_rename", targetPath, err)
	}
	cleanupTracker.Forget(partialPath)
	return nil
}

// maxPartialNameBytes 는 임시 이름의 상한이다. 대개는 255바이트까지지만 암호화한 폴더(eCryptfs — 시놀로지 등)는 143바이트다.
const maxPartialNameBytes = 143

// buildPartialTransferPath 는 받는 동안 쓰는 임시 이름이다. 원래 이름보다 길어지므로, 원래 이름이 길면 앞부분만 쓴다.
func buildPartialTransferPath(targetFS filesystemAccessor, targetPath string, jobID string) string {
	baseName := targetFS.Base(targetPath)
	if baseName == "" || baseName == "." || baseName == "/" {
		return ""
	}
	suffix := sanitizePartialTransferID(jobID)
	if suffix == "" {
		suffix = "unknown"
	}
	suffix = ".dolgate-partial." + suffix
	if keep := max(maxPartialNameBytes-len(".")-len(suffix), 0); keep < len(baseName) {
		for keep > 0 && !utf8.RuneStart(baseName[keep]) {
			keep--
		}
		baseName = baseName[:keep]
	}
	return targetFS.Join(targetFS.Dir(targetPath), "."+baseName+suffix)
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
	for {
		if err := pauseController.Wait(ctx); err != nil {
			return err
		}
		buffer, started := reporter.pace.next(), time.Now()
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
			if readBytes == len(buffer) {
				reporter.pace.took(time.Since(started))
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
