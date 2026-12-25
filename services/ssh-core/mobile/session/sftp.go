package session

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	sftppkg "github.com/pkg/sftp"

	coresftp "dolssh/services/ssh-core/internal/sftp"
	"dolssh/services/ssh-core/internal/sftpclient"
	"dolssh/services/ssh-core/internal/sftpedit"
	"dolssh/services/ssh-core/internal/sshconn"
	"dolssh/services/ssh-core/pkg/coretypes"
)

// ErrSFTPClosed is returned once an SFTP session has been closed.
var ErrSFTPClosed = errors.New("sftp session is closed")

// SFTP is a file session riding on an established connection.
//
// Files are moved by the desktop's engine (see Transfer). Listing, renaming and
// the like are answered here as plain request and response, which is all the app
// needs, in the desktop's vocabulary — entries are coretypes.SFTPFileEntry,
// filled in the same way, so a directory looks identical on both platforms.
type SFTP struct {
	client *sftpclient.Client
	engine *coresftp.Service

	mu     sync.Mutex
	closed bool
	// closing is closed by Close so that a request still waiting for the server
	// returns to the app at once.
	closing chan struct{}
	// transfers are the ones that have not ended; cancelled are the ones the app
	// gave up on, possibly before they had started.
	transfers map[string]*transferJob
	cancelled map[string]struct{}
}

// silenceTimeout is how long a request waits while the server sends nothing at
// all. pkg/sftp has no limit of its own, so a stalled server or a dropped network
// would otherwise leave a transfer running forever. A slow link does not trip it:
// every packet that arrives starts the count again.
const silenceTimeout = 60 * time.Second

// StartSFTP opens an SFTP session on the connection. Cancelling ctx while it
// opens, or a server that never answers, ends the connection (see StartShell).
func (c *Conn) StartSFTP(ctx context.Context) (*SFTP, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, ErrConnClosed
	}
	c.mu.Unlock()

	opening := sshconn.WatchOpening(ctx, c, sshconn.OpenTimeout)
	client, err := sftpclient.Open(c.client)
	if err := opening.Finish(err); err != nil {
		if client != nil {
			_ = client.Close()
		}
		return nil, fmt.Errorf("open sftp session: %w", err)
	}
	sftp := &SFTP{
		client:    client,
		closing:   make(chan struct{}),
		transfers: make(map[string]*transferJob),
		cancelled: make(map[string]struct{}),
	}
	sftp.engine = coresftp.New(sftp.onTransferEvent)
	sftp.engine.Adopt(transferEndpoint, c.client, client)
	return sftp, nil
}

// ask runs one request and returns when it does — or when the server has gone
// silent, or the session is being closed. The abandoned request ends with the
// connection.
func ask[T any](s *SFTP, silence time.Duration, request func(*sftppkg.Client) (T, error)) (T, error) {
	var zero T
	client, err := s.use()
	if err != nil {
		return zero, err
	}
	type result struct {
		value T
		err   error
	}
	answered := make(chan result, 1)
	go func() {
		value, err := request(client.Client)
		answered <- result{value, err}
	}()

	started := time.Now()
	ticker := time.NewTicker(silence / 10)
	defer ticker.Stop()
	for {
		select {
		case done := <-answered:
			return done.value, done.err
		case <-s.closing:
			return zero, ErrSFTPClosed
		case <-ticker.C:
			if time.Since(started) >= silence && client.SilentFor() >= silence {
				return zero, fmt.Errorf("the server stopped answering: %w", os.ErrDeadlineExceeded)
			}
		}
	}
}

// List returns the entries of a directory.
func (s *SFTP) List(dir string) (coretypes.SFTPListedPayload, error) {
	return ask(s, silenceTimeout, func(client *sftppkg.Client) (coretypes.SFTPListedPayload, error) {
		return list(client, dir)
	})
}

func list(client *sftppkg.Client, dir string) (coretypes.SFTPListedPayload, error) {
	// 앱은 홈을 "." 으로 열고, 돌려준 Path 를 그대로 현재 경로로 삼는다. 풀어 주지 않으면
	// 홈이 계속 "." 으로 남아 상위 폴더로 올라갈 수 없다 — 데스크톱(internal/sftp)은 같은
	// 자리에서 RealPath 로 풀기 때문에 그 증상이 없었다. 실패하면 받은 경로로 계속한다:
	// 목록 자체는 상대 경로로도 나오므로 여기서 실패를 오류로 올릴 이유가 없다.
	if resolved, resolveErr := client.RealPath(dir); resolveErr == nil && resolved != "" {
		dir = resolved
	}

	items, err := client.ReadDir(dir)
	if err != nil {
		return coretypes.SFTPListedPayload{}, fmt.Errorf("list %s: %w", dir, err)
	}

	entries := make([]coretypes.SFTPFileEntry, 0, len(items))
	for _, item := range items {
		entries = append(entries, toFileEntry(dir, item))
	}
	return coretypes.SFTPListedPayload{Path: dir, Entries: entries}, nil
}

// Mkdir creates a directory.
func (s *SFTP) Mkdir(dir string) error {
	return s.run(func(client *sftppkg.Client) error {
		if err := client.Mkdir(dir); err != nil {
			return fmt.Errorf("mkdir %s: %w", dir, err)
		}
		return nil
	})
}

// Rename moves a file or directory.
func (s *SFTP) Rename(sourcePath, targetPath string) error {
	return s.run(func(client *sftppkg.Client) error {
		if err := client.Rename(sourcePath, targetPath); err != nil {
			return fmt.Errorf("rename %s: %w", sourcePath, err)
		}
		return nil
	})
}

// Chmod changes permission bits.
func (s *SFTP) Chmod(remotePath string, mode uint32) error {
	return s.run(func(client *sftppkg.Client) error {
		if err := client.Chmod(remotePath, os.FileMode(mode)); err != nil {
			return fmt.Errorf("chmod %s: %w", remotePath, err)
		}
		return nil
	})
}

// Remove deletes a file, or an empty directory.
//
// Recursive deletion is left to the caller: it already walks the tree to report
// progress, and doing it here would duplicate that with no way to report.
func (s *SFTP) Remove(remotePath string) error {
	return s.run(func(client *sftppkg.Client) error { return remove(client, remotePath) })
}

func remove(client *sftppkg.Client, remotePath string) error {
	// A link to a folder is removed as the link it is: servers refuse to remove it
	// as a folder.
	info, statErr := client.Lstat(remotePath)
	if statErr == nil && info.IsDir() {
		if err := client.RemoveDirectory(remotePath); err != nil {
			return fmt.Errorf("remove directory %s: %w", remotePath, err)
		}
		return nil
	}

	if err := client.Remove(remotePath); err != nil {
		return fmt.Errorf("remove %s: %w", remotePath, err)
	}
	return nil
}

// Stat reports one entry, for confirming a transfer landed.
func (s *SFTP) Stat(remotePath string) (coretypes.SFTPFileEntry, error) {
	return ask(s, silenceTimeout, func(client *sftppkg.Client) (coretypes.SFTPFileEntry, error) {
		info, err := client.Stat(remotePath)
		if err != nil {
			return coretypes.SFTPFileEntry{}, fmt.Errorf("stat %s: %w", remotePath, err)
		}
		return toFileEntry(path.Dir(remotePath), info), nil
	})
}

// ReadTextFile loads a file for the built-in editor. The rules (size cap, binary
// sniffing, directory rejection) live in sftpedit so this and the desktop
// service cannot drift apart about what is editable.
func (s *SFTP) ReadTextFile(remotePath string) (sftpedit.TextFile, error) {
	return ask(s, silenceTimeout, func(client *sftppkg.Client) (sftpedit.TextFile, error) {
		return sftpedit.ReadTextFile(client, remotePath)
	})
}

// WriteTextFileRequest is one editor save. ExpectedSize/ExpectedMtime are what
// the editor saw when it opened the file; leaving them set is what turns a
// concurrent remote change into a conflict instead of a silent overwrite.
type WriteTextFileRequest struct {
	Path          string
	Content       string
	ExpectedSize  *int64
	ExpectedMtime string
	Mode          int
	PreserveMtime bool
	Force         bool
}

// WriteTextFile saves editor content back, atomically (temp + rename) so an
// interrupted save never truncates the original.
//
// Unlike the desktop service there is no sudo escalation here — the mobile
// engine tracks no sudo state, so a write the login user cannot make surfaces as
// a permission error for the app to explain.
func (s *SFTP) WriteTextFile(request WriteTextFileRequest) error {
	if strings.TrimSpace(request.Path) == "" {
		return fmt.Errorf("path is required")
	}
	return s.run(func(client *sftppkg.Client) error { return writeTextFile(client, request) })
}

func writeTextFile(client *sftppkg.Client, request WriteTextFileRequest) error {
	info, statErr := client.Stat(request.Path)
	if err := sftpedit.CheckConflict(info, statErr, sftpedit.ConflictCheck{
		ExpectedSize:  request.ExpectedSize,
		ExpectedMtime: request.ExpectedMtime,
		Force:         request.Force,
	}); err != nil {
		return err
	}

	mode := sftpedit.ResolveMode(request.Mode, info, statErr)
	return sftpedit.AtomicWrite(
		client,
		request.Path,
		[]byte(request.Content),
		mode,
		request.PreserveMtime,
		info,
		statErr,
	)
}

// Close ends the SFTP session. It is idempotent.
func (s *SFTP) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.closing)
	running := maps.Clone(s.transfers)
	s.mu.Unlock()
	s.stopTransfers(running)

	if err := s.client.Close(); err != nil && !isClosedErr(err) {
		return fmt.Errorf("close sftp session: %w", err)
	}
	return nil
}

func (s *SFTP) run(request func(*sftppkg.Client) error) error {
	_, err := ask(s, silenceTimeout, func(client *sftppkg.Client) (struct{}, error) { return struct{}{}, request(client) })
	return err
}

func (s *SFTP) use() (*sftpclient.Client, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrSFTPClosed
	}
	return s.client, nil
}

// toFileEntry fills in an entry the same way the desktop engine's
// internal/sftp does, so the browser renders both identically.
func toFileEntry(parentPath string, item os.FileInfo) coretypes.SFTPFileEntry {
	kind := "unknown"
	switch {
	case item.IsDir():
		kind = "folder"
	case item.Mode()&os.ModeSymlink != 0:
		kind = "symlink"
	case item.Mode().IsRegular():
		kind = "file"
	}

	entry := coretypes.SFTPFileEntry{
		Name:        item.Name(),
		Path:        path.Join(parentPath, item.Name()),
		IsDirectory: item.IsDir(),
		Size:        item.Size(),
		Mtime:       item.ModTime().UTC().Format(time.RFC3339),
		Kind:        kind,
		Permissions: item.Mode().String(),
	}

	// Ownership only comes through when the server reports it; the app shows the
	// numeric ids and leaves name resolution to the desktop, which has the
	// passwd/group lookup.
	if stat, ok := item.Sys().(*sftppkg.FileStat); ok && stat != nil {
		uid := int(stat.UID)
		gid := int(stat.GID)
		entry.UID = &uid
		entry.GID = &gid
	}

	return entry
}
