package sftp_test

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	pkgsftp "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/protocol"
	coresftp "dolssh/services/ssh-core/internal/sftp"
)

type sftpTestServer struct {
	addr          string
	listener      net.Listener
	rootDir       string
	hostKeyBase64 string
}

func TestServiceBrowseAndManagePaths(t *testing.T) {
	server, cleanup := newSFTPTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 32)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	if err := service.Connect("endpoint-1", "req-connect", protocol.SFTPConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	connected := waitForEvent(t, events, protocol.EventSFTPConnected)
	rootPath := connected.Payload.(protocol.SFTPConnectedPayload).Path

	if err := service.Mkdir("endpoint-1", "req-mkdir", protocol.SFTPMkdirPayload{
		Path: rootPath,
		Name: "docs",
	}); err != nil {
		t.Fatalf("mkdir failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)

	if err := service.List("endpoint-1", "req-list", protocol.SFTPListPayload{Path: rootPath}); err != nil {
		t.Fatalf("list failed: %v", err)
	}
	listed := waitForEvent(t, events, protocol.EventSFTPListed)
	listing := listed.Payload.(protocol.SFTPListedPayload)
	if len(listing.Entries) != 1 || listing.Entries[0].Name != "docs" {
		t.Fatalf("unexpected listing: %#v", listing.Entries)
	}

	if err := service.Rename("endpoint-1", "req-rename", protocol.SFTPRenamePayload{
		Path:     filepath.ToSlash(filepath.Join(rootPath, "docs")),
		NextName: "notes",
	}); err != nil {
		t.Fatalf("rename failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)

	if err := service.Chmod("endpoint-1", "req-chmod", protocol.SFTPChmodPayload{
		Path: filepath.ToSlash(filepath.Join(rootPath, "notes")),
		Mode: 0o755,
	}); err != nil {
		t.Fatalf("chmod failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)

	if err := service.List("endpoint-1", "req-list-after-chmod", protocol.SFTPListPayload{Path: rootPath}); err != nil {
		t.Fatalf("list after chmod failed: %v", err)
	}
	listedAfterChmod := waitForEvent(t, events, protocol.EventSFTPListed)
	listingAfterChmod := listedAfterChmod.Payload.(protocol.SFTPListedPayload)
	if len(listingAfterChmod.Entries) != 1 {
		t.Fatalf("unexpected listing after chmod: %#v", listingAfterChmod.Entries)
	}
	if runtime.GOOS == "windows" {
		if listingAfterChmod.Entries[0].Name != "notes" || !listingAfterChmod.Entries[0].IsDirectory {
			t.Fatalf("unexpected listing after chmod: %#v", listingAfterChmod.Entries)
		}
	} else if listingAfterChmod.Entries[0].Permissions != "drwxr-xr-x" {
		t.Fatalf("unexpected listing after chmod: %#v", listingAfterChmod.Entries)
	}

	if err := service.Delete("endpoint-1", "req-delete", protocol.SFTPDeletePayload{
		Paths: []string{filepath.ToSlash(filepath.Join(rootPath, "notes"))},
	}); err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)
}

func TestServiceTransfersLocalAndRemoteFiles(t *testing.T) {
	for _, mode := range []string{"overwrite", "exclusive"} {
		t.Run(mode, func(t *testing.T) { testTransfer(t, mode) })
	}
}
func testTransfer(t *testing.T, mode string) {
	server, cleanup := newSFTPTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 64)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	if err := service.Connect("endpoint-1", "req-connect", protocol.SFTPConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	connected := waitForEvent(t, events, protocol.EventSFTPConnected)
	rootPath := connected.Payload.(protocol.SFTPConnectedPayload).Path

	sourceDir := t.TempDir()
	localFile := filepath.Join(sourceDir, "hello.txt")
	if err := os.WriteFile(localFile, []byte("hello from local"), 0o600); err != nil {
		t.Fatalf("write local source: %v", err)
	}

	if err := service.StartTransfer("job-1", protocol.SFTPTransferStartPayload{
		Source: protocol.TransferEndpointPayload{
			Kind: "local",
			Path: sourceDir,
		},
		Target: protocol.TransferEndpointPayload{
			Kind:       "remote",
			EndpointID: "endpoint-1",
			Path:       rootPath,
		},
		Items: []protocol.TransferItemPayload{
			{
				Name:        "hello.txt",
				Path:        localFile,
				IsDirectory: false,
				Size:        int64(len("hello from local")),
			},
		},
		ConflictResolution: mode,
	}); err != nil {
		t.Fatalf("start transfer failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventSFTPTransferCompleted)

	if err := service.List("endpoint-1", "req-list", protocol.SFTPListPayload{Path: rootPath}); err != nil {
		t.Fatalf("list remote after upload failed: %v", err)
	}
	listing := waitForEvent(t, events, protocol.EventSFTPListed).Payload.(protocol.SFTPListedPayload)
	if len(listing.Entries) == 0 || listing.Entries[0].Name != "hello.txt" {
		t.Fatalf("expected uploaded file in remote listing, got %#v", listing.Entries)
	}

	destinationDir := t.TempDir()
	collision := filepath.Join(destinationDir, ".hello.txt.dolgate-partial.job-2")
	if mode == "exclusive" {
		if err := os.WriteFile(collision, []byte("untouched"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := service.StartTransfer("job-2", protocol.SFTPTransferStartPayload{
		Source: protocol.TransferEndpointPayload{
			Kind:       "remote",
			EndpointID: "endpoint-1",
			Path:       rootPath,
		},
		Target: protocol.TransferEndpointPayload{
			Kind: "local",
			Path: destinationDir,
		},
		Items: []protocol.TransferItemPayload{
			{
				Name:        "hello.txt",
				Path:        filepath.ToSlash(filepath.Join(rootPath, "hello.txt")),
				IsDirectory: false,
				Size:        int64(len("hello from local")),
			},
		},
		ConflictResolution: mode,
	}); err != nil {
		t.Fatalf("start download failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventSFTPTransferCompleted)

	if mode == "exclusive" {
		b, err := os.ReadFile(collision)
		if err != nil || string(b) != "untouched" {
			t.Fatalf("collision damaged %q %v", b, err)
		}
	}
	content, err := os.ReadFile(filepath.Join(destinationDir, "hello.txt"))
	if err != nil {
		t.Fatalf("read downloaded file: %v", err)
	}
	if !bytes.Equal(content, []byte("hello from local")) {
		t.Fatalf("unexpected downloaded content: %q", content)
	}
}

// 실패는 원인 코드와 함께 온다 — 목록은 sftpError 의 errorCode, 덮어쓰지 않는 전송은 단계·경로까지.
func TestServiceReportsStructuredSFTPFailures(t *testing.T) {
	server, cleanup := newSFTPTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 64)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	if err := service.Connect("endpoint-1", "req-connect", protocol.SFTPConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	connected := waitForEvent(t, events, protocol.EventSFTPConnected).Payload.(protocol.SFTPConnectedPayload)
	if !connected.HomeResolved {
		t.Fatalf("home not resolved: %#v", connected)
	}
	rootPath := connected.Path
	if err := os.WriteFile(filepath.Join(server.rootDir, "file.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(server.rootDir, "folder"), 0o700); err != nil {
		t.Fatal(err)
	}
	remote := func(name string) string { return filepath.ToSlash(filepath.Join(rootPath, name)) }

	// 파일 아래 경로. 리눅스·macOS 의 서버는 SSH_FX_FAILURE 에 원인 문장("not a directory")만 싣는다 — 다시
	// 보는 Stat 도 실패하므로 문장 판정만 이것을 not_a_directory 로 가른다. 이 테스트 서버는 테스트를 돌리는
	// 컴퓨터의 파일 시스템을 그대로 쓰는데, Windows 는 이 경우 "경로 없음"(ERROR_PATH_NOT_FOUND)으로 답해
	// 서버가 SSH_FX_NO_SUCH_FILE 을 보낸다 — 그 답의 올바른 판정은 not_found 다.
	underFile := "not_a_directory"
	if runtime.GOOS == "windows" {
		underFile = "not_found"
	}
	for _, tc := range []struct{ path, code string }{
		{remote("missing"), "not_found"},
		{remote("file.txt"), "not_a_directory"},
		{remote("file.txt/sub"), underFile},
	} {
		if err := service.List("endpoint-1", "req-list", protocol.SFTPListPayload{Path: tc.path}); err != nil {
			t.Fatalf("list %s returned %v, want an sftpError event", tc.path, err)
		}
		failed := waitForEvent(t, events, protocol.EventSFTPError)
		payload := failed.Payload.(protocol.ErrorPayload)
		if failed.RequestID != "req-list" || failed.EndpointID != "endpoint-1" || payload.ErrorCode != tc.code || payload.Message == "" {
			t.Fatalf("list %s failure = %#v %#v", tc.path, failed, payload)
		}
	}

	localDir := t.TempDir()
	transfer := func(jobID string, source, target protocol.TransferEndpointPayload, item protocol.TransferItemPayload) protocol.SFTPTransferProgressPayload {
		t.Helper()
		if err := service.StartTransfer(jobID, protocol.SFTPTransferStartPayload{
			Source:             source,
			Target:             target,
			Items:              []protocol.TransferItemPayload{item},
			ConflictResolution: "exclusive",
		}); err != nil {
			t.Fatal(err)
		}
		return waitForEvent(t, events, protocol.EventSFTPTransferFailed).Payload.(protocol.SFTPTransferProgressPayload)
	}
	remoteEndpoint := protocol.TransferEndpointPayload{Kind: "remote", EndpointID: "endpoint-1", Path: rootPath}
	localEndpoint := protocol.TransferEndpointPayload{Kind: "local", Path: localDir}

	missing := transfer("job-missing", remoteEndpoint, localEndpoint, protocol.TransferItemPayload{Name: "missing.txt", Path: remote("missing.txt")})
	if missing.ErrorCode != "not_found" || missing.ErrorOperation != "source_stat" || missing.ErrorPath != remote("missing.txt") {
		t.Fatalf("missing download = %#v", missing)
	}
	folder := transfer("job-folder", remoteEndpoint, localEndpoint, protocol.TransferItemPayload{Name: "folder", Path: remote("folder")})
	if folder.ErrorCode != "is_a_directory" || folder.ErrorOperation != "source_stat" {
		t.Fatalf("folder download = %#v", folder)
	}
	localFile := filepath.Join(localDir, "file.txt")
	if err := os.WriteFile(localFile, []byte("local"), 0o600); err != nil {
		t.Fatal(err)
	}
	exists := transfer("job-exists", localEndpoint, remoteEndpoint, protocol.TransferItemPayload{Name: "file.txt", Path: localFile})
	if exists.ErrorCode != "destination_exists" || exists.ErrorOperation != "target_stat" {
		t.Fatalf("upload over an existing file = %#v", exists)
	}
	if b, _ := os.ReadFile(filepath.Join(server.rootDir, "file.txt")); string(b) != "x" {
		t.Fatalf("existing remote file changed: %q", b)
	}
}

func TestServiceConnectsWithKeyboardInteractive(t *testing.T) {
	server, cleanup := newKeyboardInteractiveSFTPTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 32)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	connectDone := make(chan error, 1)
	go func() {
		connectDone <- service.Connect("endpoint-ki", "req-connect-ki", protocol.SFTPConnectPayload{
			Host:                 "127.0.0.1",
			Port:                 server.port(),
			Username:             "tester",
			AuthType:             "keyboardInteractive",
			TrustedHostKeyBase64: server.hostKeyBase64,
		})
	}()

	challengeEvent := waitForEvent(t, events, protocol.EventKeyboardInteractiveChallenge)
	if challengeEvent.EndpointID != "endpoint-ki" {
		t.Fatalf("unexpected challenge endpoint: %s", challengeEvent.EndpointID)
	}
	challenge := challengeEvent.Payload.(protocol.KeyboardInteractiveChallengePayload)
	if len(challenge.Prompts) != 2 {
		t.Fatalf("unexpected prompt count: %#v", challenge.Prompts)
	}

	if err := service.RespondKeyboardInteractive("endpoint-ki", challenge.ChallengeID, []string{"ABCD-1234", ""}); err != nil {
		t.Fatalf("respond keyboard interactive failed: %v", err)
	}

	resolvedEvent := waitForEvent(t, events, protocol.EventKeyboardInteractiveResolved)
	if resolvedEvent.EndpointID != "endpoint-ki" {
		t.Fatalf("unexpected resolved endpoint: %s", resolvedEvent.EndpointID)
	}
	connectedEvent := waitForEvent(t, events, protocol.EventSFTPConnected)
	if connectedEvent.EndpointID != "endpoint-ki" {
		t.Fatalf("unexpected connected endpoint: %s", connectedEvent.EndpointID)
	}

	if err := <-connectDone; err != nil {
		t.Fatalf("connect failed: %v", err)
	}
}

func TestServiceReadsAndWritesFiles(t *testing.T) {
	server, cleanup := newSFTPTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 64)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	if err := service.Connect("endpoint-1", "req-connect", protocol.SFTPConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	connected := waitForEvent(t, events, protocol.EventSFTPConnected)
	rootPath := connected.Payload.(protocol.SFTPConnectedPayload).Path

	// Seed a text file on disk, then read it over SFTP.
	textPath := filepath.Join(server.rootDir, "config.conf")
	if err := os.WriteFile(textPath, []byte("port = 8080\n"), 0o644); err != nil {
		t.Fatalf("seed file: %v", err)
	}
	remotePath := filepath.ToSlash(filepath.Join(rootPath, "config.conf"))

	if err := service.ReadFile("endpoint-1", "req-read", protocol.SFTPReadFilePayload{Path: remotePath}); err != nil {
		t.Fatalf("read failed: %v", err)
	}
	read := waitForEvent(t, events, protocol.EventSFTPFileRead).Payload.(protocol.SFTPFileReadPayload)
	if read.Content != "port = 8080\n" {
		t.Fatalf("unexpected content: %q", read.Content)
	}
	if read.Size != int64(len("port = 8080\n")) {
		t.Fatalf("unexpected size: %d", read.Size)
	}

	// Edit + save a same-length change (the kind size-only diffing would miss).
	if err := service.WriteFile("endpoint-1", "req-write", protocol.SFTPWriteFilePayload{
		Path:          remotePath,
		Content:       "port = 9090\n",
		Mode:          read.Mode,
		ExpectedSize:  &read.Size,
		ExpectedMtime: read.Mtime,
	}); err != nil {
		t.Fatalf("write failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)

	saved, err := os.ReadFile(textPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(saved) != "port = 9090\n" {
		t.Fatalf("unexpected saved content: %q", string(saved))
	}

	// Conflict: an external size change makes the snapshot stale.
	if err := os.WriteFile(textPath, []byte("x\n"), 0o644); err != nil {
		t.Fatalf("external change: %v", err)
	}
	conflictErr := service.WriteFile("endpoint-1", "req-conflict", protocol.SFTPWriteFilePayload{
		Path:         remotePath,
		Content:      "port = 1234\n",
		Mode:         read.Mode,
		ExpectedSize: &read.Size,
	})
	if conflictErr == nil || !strings.Contains(conflictErr.Error(), "sftp-conflict:") {
		t.Fatalf("expected conflict error, got: %v", conflictErr)
	}

	// Force overwrites despite the stale snapshot.
	if err := service.WriteFile("endpoint-1", "req-force", protocol.SFTPWriteFilePayload{
		Path:    remotePath,
		Content: "port = 1234\n",
		Mode:    read.Mode,
		Force:   true,
	}); err != nil {
		t.Fatalf("force write failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPAck)
	forced, err := os.ReadFile(textPath)
	if err != nil {
		t.Fatalf("read back forced: %v", err)
	}
	if string(forced) != "port = 1234\n" {
		t.Fatalf("unexpected forced content: %q", string(forced))
	}

	// Binary content is rejected by ReadFile.
	if err := os.WriteFile(filepath.Join(server.rootDir, "blob.bin"), []byte{0x00, 0x01, 0x02, 0x00}, 0o644); err != nil {
		t.Fatalf("seed binary: %v", err)
	}
	binErr := service.ReadFile("endpoint-1", "req-bin", protocol.SFTPReadFilePayload{
		Path: filepath.ToSlash(filepath.Join(rootPath, "blob.bin")),
	})
	if binErr == nil || !strings.Contains(binErr.Error(), "binary") {
		t.Fatalf("expected binary rejection, got: %v", binErr)
	}

	// Directories are not editable.
	dirErr := service.ReadFile("endpoint-1", "req-dir", protocol.SFTPReadFilePayload{Path: rootPath})
	if dirErr == nil || !strings.Contains(dirErr.Error(), "directory") {
		t.Fatalf("expected directory rejection, got: %v", dirErr)
	}
}

func waitForEvent(t *testing.T, events <-chan protocol.Event, expected protocol.EventType) protocol.Event {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Type == expected {
				return event
			}
		case <-timeout:
			t.Fatalf("timed out waiting for event %s", expected)
		}
	}
}

func newSFTPTestServer(t *testing.T) (*sftpTestServer, func()) {
	t.Helper()

	hostPrivateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate host key: %v", err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPrivateKey)
	if err != nil {
		t.Fatalf("create host signer: %v", err)
	}

	userPrivateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate user key: %v", err)
	}
	userSigner, err := ssh.NewSignerFromKey(userPrivateKey)
	if err != nil {
		t.Fatalf("create user signer: %v", err)
	}
	_ = pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(userPrivateKey),
	})

	serverConfig := &ssh.ServerConfig{
		PasswordCallback: func(conn ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
			if conn.User() == "tester" && string(password) == "s3cret" {
				return nil, nil
			}
			return nil, fmt.Errorf("invalid password")
		},
		PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if conn.User() == "tester" && bytes.Equal(key.Marshal(), userSigner.PublicKey().Marshal()) {
				return nil, nil
			}
			return nil, fmt.Errorf("invalid public key")
		},
	}
	serverConfig.AddHostKey(hostSigner)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	server := &sftpTestServer{
		addr:          listener.Addr().String(),
		listener:      listener,
		rootDir:       t.TempDir(),
		hostKeyBase64: base64.StdEncoding.EncodeToString(hostSigner.PublicKey().Marshal()),
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handleSFTPConnection(conn, serverConfig, server.rootDir)
		}
	}()

	return server, func() {
		_ = listener.Close()
		wg.Wait()
	}
}

func newKeyboardInteractiveSFTPTestServer(t *testing.T) (*sftpTestServer, func()) {
	t.Helper()

	hostPrivateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate host key: %v", err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPrivateKey)
	if err != nil {
		t.Fatalf("create host signer: %v", err)
	}

	serverConfig := &ssh.ServerConfig{
		KeyboardInteractiveCallback: func(conn ssh.ConnMetadata, challenger ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			if conn.User() != "tester" {
				return nil, fmt.Errorf("invalid user")
			}
			responses, err := challenger(
				conn.User(),
				"Open https://warpgate.example.com/authorize and enter code ABCD-1234",
				[]string{"Verification code", "Press Enter to continue"},
				[]bool{true, true},
			)
			if err != nil {
				return nil, err
			}
			if len(responses) != 2 || responses[0] != "ABCD-1234" || responses[1] != "" {
				return nil, fmt.Errorf("unexpected keyboard-interactive responses: %#v", responses)
			}
			return nil, nil
		},
	}
	serverConfig.AddHostKey(hostSigner)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	server := &sftpTestServer{
		addr:          listener.Addr().String(),
		listener:      listener,
		rootDir:       t.TempDir(),
		hostKeyBase64: base64.StdEncoding.EncodeToString(hostSigner.PublicKey().Marshal()),
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handleSFTPConnection(conn, serverConfig, server.rootDir)
		}
	}()

	return server, func() {
		_ = listener.Close()
		wg.Wait()
	}
}

func (s *sftpTestServer) port() int {
	_, portText, _ := net.SplitHostPort(s.addr)
	var port int
	fmt.Sscanf(portText, "%d", &port)
	return port
}

func handleSFTPConnection(raw net.Conn, config *ssh.ServerConfig, rootDir string) {
	serverConn, chans, reqs, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	defer serverConn.Close()

	go ssh.DiscardRequests(reqs)

	for newChannel := range chans {
		if newChannel.ChannelType() != "session" {
			_ = newChannel.Reject(ssh.UnknownChannelType, "unsupported channel type")
			continue
		}

		channel, requests, err := newChannel.Accept()
		if err != nil {
			continue
		}

		go func(ch ssh.Channel, in <-chan *ssh.Request) {
			defer ch.Close()
			for req := range in {
				switch req.Type {
				case "subsystem":
					var payload struct {
						Name string
					}
					if err := ssh.Unmarshal(req.Payload, &payload); err != nil || payload.Name != "sftp" {
						_ = req.Reply(false, nil)
						return
					}
					_ = req.Reply(true, nil)
					server, err := pkgsftp.NewServer(ch, pkgsftp.WithServerWorkingDirectory(rootDir))
					if err != nil {
						return
					}
					_ = server.Serve()
					_ = server.Close()
					return
				default:
					_ = req.Reply(false, nil)
				}
			}
		}(channel, requests)
	}
}

// 열린 SSH 연결 위에 SFTP 를 연다 — 다시 로그인하지 않는다. SFTP 를 닫아도 연결은 그대로 살아 있고(세션의 것이다),
// 세션이 닫히면 SFTP 도 정리돼 끊겼다고 알린다.
func TestServiceAttachesSFTPToAnOpenConnection(t *testing.T) {
	server, cleanup := newSFTPTestServer(t)
	defer cleanup()

	client, err := ssh.Dial("tcp", server.addr, &ssh.ClientConfig{
		User:            "tester",
		Auth:            []ssh.AuthMethod{ssh.Password("s3cret")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer client.Close()

	events := make(chan protocol.Event, 32)
	service := coresftp.New(func(event protocol.Event) {
		events <- event
	})
	defer service.Shutdown()

	closed := make(chan struct{})
	if err := service.Attach("endpoint-1", "req-attach", client, closed); err != nil {
		t.Fatalf("attach: %v", err)
	}
	connected := waitForEvent(t, events, protocol.EventSFTPConnected)
	payload := connected.Payload.(protocol.SFTPConnectedPayload)
	if !payload.HomeResolved || payload.Path == "" || payload.SudoStatus != "unavailable" {
		t.Fatalf("connected payload = %#v", payload)
	}
	if err := os.WriteFile(filepath.Join(server.rootDir, "hello.txt"), []byte("hi"), 0o600); err != nil {
		t.Fatalf("seed file: %v", err)
	}
	if err := service.List("endpoint-1", "req-list", protocol.SFTPListPayload{Path: payload.Path}); err != nil {
		t.Fatalf("list: %v", err)
	}
	listing := waitForEvent(t, events, protocol.EventSFTPListed).Payload.(protocol.SFTPListedPayload)
	if len(listing.Entries) != 1 || listing.Entries[0].Name != "hello.txt" {
		t.Fatalf("listing = %#v", listing.Entries)
	}
	if err := service.Attach("endpoint-1", "req-again", client, closed); err == nil {
		t.Fatalf("attaching the same endpoint twice must fail")
	}

	// SFTP 를 닫아도 세션의 연결은 산다.
	if err := service.Disconnect("endpoint-1", "req-disconnect"); err != nil {
		t.Fatalf("disconnect: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPDisconnected)
	session, err := client.NewSession()
	if err != nil {
		t.Fatalf("the session's connection was closed with the SFTP: %v", err)
	}
	_ = session.Close()

	// 세션이 닫히면 그 위의 SFTP 도 정리된다.
	if err := service.Attach("endpoint-2", "req-attach-2", client, closed); err != nil {
		t.Fatalf("attach again: %v", err)
	}
	waitForEvent(t, events, protocol.EventSFTPConnected)
	close(closed)
	gone := waitForEvent(t, events, protocol.EventSFTPDisconnected)
	if gone.EndpointID != "endpoint-2" {
		t.Fatalf("disconnected endpoint = %q", gone.EndpointID)
	}
	if err := service.List("endpoint-2", "req-list-2", protocol.SFTPListPayload{Path: payload.Path}); err == nil {
		t.Fatalf("the SFTP of a closed session must be gone")
	}
}
