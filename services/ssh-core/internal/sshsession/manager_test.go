package sshsession_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/autocomplete"
	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/sshcmd"
	"dolssh/services/ssh-core/internal/sshconn"
	"dolssh/services/ssh-core/internal/sshsession"
)

type sshTestServer struct {
	addr            string
	listener        net.Listener
	windowChanges   chan [2]int
	globalRequests  chan string
	sessionRequests chan string
	terminalModes   chan string
	hostKeyBase64   string

	shellPath                 string
	shellInputs               chan []byte
	promptMarkerOnIntegration bool
	execDelay                 time.Duration
	agentForwardingAccepted   bool
	// execResponder, when set, handles an exec request for a matching command by
	// returning custom stdout/stderr/exit status. Returning handled=false falls
	// through to the default behaviour (echo shellPath, exit 0).
	execResponder func(command string) (stdout, stderr string, status uint32, handled bool)
	// execInputResponder 는 execResponder 와 같되 명령의 입력(stdin)을 끝까지 읽은 뒤 답한다.
	execInputResponder func(command string, stdin []byte) (stdout, stderr string, status uint32, handled bool)

	// keyboardInteractive 가 설정되면 서버가 그 방식을 제시한다. OTP 서버(비밀번호 → 인증 코드로
	// 여러 라운드를 주는 것)를 흉내내는 데 쓴다.
	keyboardInteractive func(ssh.ConnMetadata, ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error)
	// passwordDisabled 는 password 방식을 아예 제시하지 않게 한다. 실제 OTP 서버가 그렇고, 남겨
	// 두면 클라이언트가 password 로 먼저 붙어 keyboard-interactive 경로를 지나가지 않는다.
	passwordDisabled bool
	// floodingShell 이면 셸이 끝없이 출력하고(`yes` 처럼), 실제로 써 보낸 양을 floodWritten 에 센다.
	floodingShell bool
	floodWritten  atomic.Int64
	// finiteShellBytes 가 0 보다 크면 셸이 그만큼 쓰고 끝난다(`seq …; exit` 처럼).
	finiteShellBytes int
}

func TestManagerPasswordFlow(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 16)
	streams := make(chan []byte, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, payload []byte) {
		streams <- payload
	})

	err := manager.Connect("session-1", "req-1", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventConnected)

	if err := manager.WriteBytes("session-1", []byte("ping\n")); err != nil {
		t.Fatalf("write failed: %v", err)
	}

	if err := manager.Resize("session-1", 120, 40); err != nil {
		t.Fatalf("resize failed: %v", err)
	}

	select {
	case dims := <-server.windowChanges:
		if dims != [2]int{120, 40} {
			t.Fatalf("unexpected window change: %#v", dims)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for window change")
	}

	decoded := waitForStream(t, streams)
	if !bytes.Contains(decoded, []byte("welcome")) && !bytes.Contains(decoded, []byte("ping")) {
		t.Fatalf("unexpected stream contents: %q", decoded)
	}

	if err := manager.Disconnect("session-1"); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventClosed)
}

// 서버의 커널이 글자를 UTF-8 로 세게 한다. 이것이 없으면 cat·read 에서 한글을 지울 때 한 바이트만 지워진다.
func TestManagerAsksForUTF8Terminal(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()

	manager := sshsession.NewManager(func(protocol.Event) {}, func(protocol.StreamFrame, []byte) {})
	if err := manager.Connect("session-utf8", "req-utf8", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	defer manager.Disconnect("session-utf8")

	select {
	case modes := <-server.terminalModes:
		if !strings.Contains(modes, string([]byte{ssh.IUTF8, 0, 0, 0, 1})) {
			t.Fatalf("pty-req 에 IUTF8 이 없다: %x", modes)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for pty-req")
	}
}

func TestManagerPrivateKeyFlow(t *testing.T) {
	server, privateKeyPEM, cleanup := newSSHTestServer(t)
	defer cleanup()

	keyPath := filepath.Join(t.TempDir(), "id_rsa")
	if err := os.WriteFile(keyPath, privateKeyPEM, 0o600); err != nil {
		t.Fatalf("write private key: %v", err)
	}

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {})

	err := manager.Connect("session-2", "req-2", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "privateKey",
		PrivateKeyPEM:        string(privateKeyPEM),
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 100,
		Rows:                 30,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventConnected)
}

func TestManagerSendsKeepAliveRequests(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManagerWithConfig(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {}, sshsession.ManagerConfig{
		SSHKeepAliveInterval: 25 * time.Millisecond,
	})

	err := manager.Connect("session-3", "req-3", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventConnected)

	select {
	case requestType := <-server.globalRequests:
		if requestType != "keepalive@openssh.com" {
			t.Fatalf("unexpected global request: %s", requestType)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for keepalive request")
	}

	if err := manager.Disconnect("session-3"); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}

	waitForEvent(t, events, protocol.EventClosed)
}

func TestManagerEagerInstallsShellIntegrationForSupportedShell(t *testing.T) {
	server, _, cleanup := newSSHTestServer(
		t,
		// Models hosts where $SHELL may be /bin/sh but the exec shell exposes
		// BASH_VERSION, so the capability probe returns "bash".
		withRemoteShell("bash"),
		withPromptMarkerOnIntegration(),
	)
	defer cleanup()

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {})

	err := manager.Connect("session-bash", "req-bash", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventConnected)

	input := waitForShellInput(t, server.shellInputs)
	if !bytes.Contains(input, []byte("__ds_o")) {
		t.Fatalf("expected shell integration init input, got %q", input)
	}

	if err := manager.InstallShellIntegration("session-bash"); err != nil {
		t.Fatalf("second install failed: %v", err)
	}
	assertNoShellInput(t, server.shellInputs)
}

func TestManagerEagerInstallsShellIntegrationForFishShell(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t, withRemoteShell("/usr/bin/fish"))
	defer cleanup()

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {})

	err := manager.Connect("session-fish", "req-fish", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventConnected)

	input := waitForShellInput(t, server.shellInputs)
	if !bytes.Contains(input, []byte("fish_prompt")) {
		t.Fatalf("expected fish shell integration init input, got %q", input)
	}

	if err := manager.InstallShellIntegration("session-fish"); err != nil {
		t.Fatalf("second install failed: %v", err)
	}
	assertNoShellInput(t, server.shellInputs)
}

func TestManagerRequestsAgentForwardingBeforeShell(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix socket agent forwarding test is not supported on Windows")
	}

	server, _, cleanup := newSSHTestServer(t, withAgentForwardingAccepted())
	defer cleanup()
	agentSocket, agentCleanup := newFakeUnixAgentSocket(t)
	defer agentCleanup()

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {})

	err := manager.Connect("session-agent", "req-agent", protocol.ConnectPayload{
		Host:                        "127.0.0.1",
		Port:                        server.port(),
		Username:                    "tester",
		AuthType:                    "password",
		Password:                    "s3cret",
		TrustedHostKeyBase64:        server.hostKeyBase64,
		Cols:                        80,
		Rows:                        24,
		AgentForwarding:             true,
		AgentForwardingEndpointKind: "unix",
		AgentForwardingEndpoint:     agentSocket,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	event := waitForEvent(t, events, protocol.EventAgentForwardingStatus)
	payload, ok := event.Payload.(protocol.AgentForwardingStatusPayload)
	if !ok {
		t.Fatalf("unexpected agent forwarding payload: %#v", event.Payload)
	}
	if payload.Status != "active" {
		t.Fatalf("expected active agent forwarding status, got %#v", payload)
	}
	waitForEvent(t, events, protocol.EventConnected)

	waitForSessionRequest(t, server.sessionRequests, "pty-req")
	waitForSessionRequest(t, server.sessionRequests, "auth-agent-req@openssh.com")
	waitForSessionRequest(t, server.sessionRequests, "shell")
}

func TestManagerAgentForwardingMissingEndpointEmitsUnavailableAndContinues(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t, withAgentForwardingAccepted())
	defer cleanup()

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		events <- event
	}, func(_ protocol.StreamFrame, _ []byte) {})

	err := manager.Connect("session-agent-missing", "req-agent-missing", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
		AgentForwarding:      true,
	})
	if err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	event := waitForEvent(t, events, protocol.EventAgentForwardingStatus)
	payload, ok := event.Payload.(protocol.AgentForwardingStatusPayload)
	if !ok {
		t.Fatalf("unexpected agent forwarding payload: %#v", event.Payload)
	}
	if payload.Status != "unavailable" || payload.Reason != "agent-endpoint-missing" {
		t.Fatalf("expected missing endpoint status, got %#v", payload)
	}
	waitForEvent(t, events, protocol.EventConnected)

	waitForSessionRequest(t, server.sessionRequests, "pty-req")
	waitForSessionRequest(t, server.sessionRequests, "shell")
	assertNoSessionRequest(t, server.sessionRequests, "auth-agent-req@openssh.com")
}

func waitForEvent(t *testing.T, events <-chan protocol.Event, expected protocol.EventType) protocol.Event {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Type == expected {
				return event
			}
		case <-deadline:
			t.Fatalf("timed out waiting for event %s", expected)
		}
	}
}

func waitForSessionRequest(t *testing.T, requests <-chan string, expected string) {
	t.Helper()
	select {
	case requestType := <-requests:
		if requestType != expected {
			t.Fatalf("expected session request %s, got %s", expected, requestType)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for session request %s", expected)
	}
}

func assertNoSessionRequest(t *testing.T, requests <-chan string, unexpected string) {
	t.Helper()
	select {
	case requestType := <-requests:
		if requestType == unexpected {
			t.Fatalf("unexpected session request %s", unexpected)
		}
	case <-time.After(150 * time.Millisecond):
	}
}

func waitForStream(t *testing.T, streams <-chan []byte) []byte {
	t.Helper()
	select {
	case chunk := <-streams:
		return chunk
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream chunk")
		return nil
	}
}

func waitForShellInput(t *testing.T, inputs <-chan []byte) []byte {
	t.Helper()
	select {
	case input := <-inputs:
		return input
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for shell input")
		return nil
	}
}

func assertNoShellInput(t *testing.T, inputs <-chan []byte) {
	t.Helper()
	select {
	case input := <-inputs:
		t.Fatalf("unexpected shell input: %q", input)
	case <-time.After(150 * time.Millisecond):
	}
}

type sshTestServerOption func(*sshTestServer)

func withRemoteShell(path string) sshTestServerOption {
	return func(server *sshTestServer) {
		server.shellPath = path
	}
}

func withPromptMarkerOnIntegration() sshTestServerOption {
	return func(server *sshTestServer) {
		server.promptMarkerOnIntegration = true
	}
}

func withAgentForwardingAccepted() sshTestServerOption {
	return func(server *sshTestServer) {
		server.agentForwardingAccepted = true
	}
}

// withOtpKeyboardInteractive 는 OTP 서버를 흉내낸다: 1 라운드 비밀번호, 2 라운드 인증 코드,
// 3 라운드는 프롬프트 없는 알림(RFC 4256 이 허용한다). password 방식은 제시하지 않는다.
func withOtpKeyboardInteractive(password, code string, failures chan<- error) sshTestServerOption {
	return func(server *sshTestServer) {
		server.passwordDisabled = true
		server.keyboardInteractive = func(
			_ ssh.ConnMetadata,
			challenge ssh.KeyboardInteractiveChallenge,
		) (*ssh.Permissions, error) {
			report := func(err error) (*ssh.Permissions, error) {
				select {
				case failures <- err:
				default:
				}
				return nil, err
			}

			answers, err := challenge("", "", []string{"Password:"}, []bool{false})
			if err != nil {
				return report(fmt.Errorf("password round: %w", err))
			}
			if len(answers) != 1 || answers[0] != password {
				return report(fmt.Errorf("password round answers = %q", answers))
			}

			answers, err = challenge("", "", []string{"Verification code:"}, []bool{false})
			if err != nil {
				return report(fmt.Errorf("code round: %w", err))
			}
			if len(answers) != 1 || answers[0] != code {
				return report(fmt.Errorf("code round answers = %q", answers))
			}

			// 프롬프트 0 개. 규격상 빈 응답이 곧바로 와야 한다.
			answers, err = challenge("", "Access granted.", nil, nil)
			if err != nil {
				return report(fmt.Errorf("info round: %w", err))
			}
			if len(answers) != 0 {
				return report(fmt.Errorf("info round answers = %q, want none", answers))
			}
			return nil, nil
		}
	}
}

func newFakeUnixAgentSocket(t *testing.T) (string, func()) {
	t.Helper()

	dir, err := os.MkdirTemp("/tmp", "dg-agent-*")
	if err != nil {
		t.Fatalf("create unix agent socket dir: %v", err)
	}
	socketPath := filepath.Join(dir, "a.sock")
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		_ = os.RemoveAll(dir)
		t.Fatalf("listen unix agent socket: %v", err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()

	return socketPath, func() {
		_ = listener.Close()
		<-done
		_ = os.RemoveAll(dir)
	}
}

func newSSHTestServer(t *testing.T, options ...sshTestServerOption) (*sshTestServer, []byte, func()) {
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

	privateKeyPEM := pem.EncodeToMemory(&pem.Block{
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

	server := &sshTestServer{
		addr:            listener.Addr().String(),
		listener:        listener,
		windowChanges:   make(chan [2]int, 8),
		globalRequests:  make(chan string, 8),
		sessionRequests: make(chan string, 16),
		terminalModes:   make(chan string, 1),
		shellInputs:     make(chan []byte, 16),
		hostKeyBase64:   base64.StdEncoding.EncodeToString(hostSigner.PublicKey().Marshal()),
	}
	for _, option := range options {
		option(server)
	}
	// 옵션이 서버 구조체를 채운 뒤에 인증 설정을 맞춘다.
	if server.keyboardInteractive != nil {
		serverConfig.KeyboardInteractiveCallback = server.keyboardInteractive
	}
	if server.passwordDisabled {
		serverConfig.PasswordCallback = nil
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
			go handleConnection(conn, serverConfig, server)
		}
	}()

	cleanup := func() {
		_ = listener.Close()
		wg.Wait()
	}

	return server, privateKeyPEM, cleanup
}

func (s *sshTestServer) port() int {
	_, portText, _ := net.SplitHostPort(s.addr)
	var port int
	fmt.Sscanf(portText, "%d", &port)
	return port
}

func TestManagerRunHostCommand(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()
	server.shellPath = "/bin/sh" // non-empty so exec requests are accepted
	// 명령은 로그인 셸(sh -lc '…')로 감싸져 오므로 부분 일치로 확인한다.
	server.execResponder = func(command string) (string, string, uint32, bool) {
		if strings.Contains(command, "do-thing") {
			return "line1\nline2\n", "oops\n", 7, true
		}
		return "", "", 0, false
	}

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		select {
		case events <- event:
		default:
		}
	}, func(_ protocol.StreamFrame, _ []byte) {})

	if err := manager.Connect("session-run", "req-run", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventConnected)

	// Non-zero exit + stderr on a separate exec channel (not the PTY).
	stdout, stderr, exitCode, truncated, err := manager.RunHostCommand("session-run", "do-thing", 5000)
	if err != nil {
		t.Fatalf("RunHostCommand() error = %v", err)
	}
	if stdout != "line1\nline2\n" || stderr != "oops\n" || exitCode != 7 || truncated {
		t.Fatalf("unexpected result: stdout=%q stderr=%q exit=%d trunc=%v", stdout, stderr, exitCode, truncated)
	}

	// Unknown session surfaces an error (not a zero exit).
	if _, _, _, _, err := manager.RunHostCommand("missing", "ls", 1000); err == nil {
		t.Fatal("expected error for unknown session")
	}
}

func handleConnection(raw net.Conn, config *ssh.ServerConfig, server *sshTestServer) {
	serverConn, chans, reqs, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	defer serverConn.Close()

	go func() {
		for req := range reqs {
			server.globalRequests <- req.Type
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}()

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
			var echoStarted sync.Once
			for req := range in {
				select {
				case server.sessionRequests <- req.Type:
				default:
				}
				switch req.Type {
				case "exec":
					if server.execDelay > 0 {
						time.Sleep(server.execDelay)
					}
					if server.shellPath == "" {
						_ = req.Reply(false, nil)
						return
					}
					_ = req.Reply(true, nil)
					if server.execInputResponder != nil {
						var execPayload struct{ Command string }
						_ = ssh.Unmarshal(req.Payload, &execPayload)
						stdin, _ := io.ReadAll(ch)
						if stdout, stderr, status, handled := server.execInputResponder(execPayload.Command, stdin); handled {
							_, _ = ch.Write([]byte(stdout))
							_, _ = ch.Stderr().Write([]byte(stderr))
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
							return
						}
					}
					if server.execResponder != nil {
						var execPayload struct{ Command string }
						_ = ssh.Unmarshal(req.Payload, &execPayload)
						if stdout, stderr, status, handled := server.execResponder(execPayload.Command); handled {
							if stdout != "" {
								_, _ = ch.Write([]byte(stdout))
							}
							if stderr != "" {
								_, _ = ch.Stderr().Write([]byte(stderr))
							}
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
							return
						}
					}
					_, _ = ch.Write([]byte(server.shellPath + "\n"))
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
					return
				case "pty-req":
					var pty struct {
						Term                          string
						Cols, Rows, WidthPx, HeightPx uint32
						Modes                         string
					}
					_ = ssh.Unmarshal(req.Payload, &pty)
					select {
					case server.terminalModes <- pty.Modes:
					default:
					}
					_ = req.Reply(true, nil)
				case "auth-agent-req@openssh.com":
					_ = req.Reply(server.agentForwardingAccepted, nil)
				case "shell":
					_ = req.Reply(true, nil)
					if server.floodingShell {
						go floodShell(ch, server)
						continue
					}
					if server.finiteShellBytes > 0 {
						go finiteShell(ch, server.finiteShellBytes)
						continue
					}
					_, _ = ch.Write([]byte("welcome\n"))
					echoStarted.Do(func() {
						go echoShell(ch, server)
					})
				case "window-change":
					if len(req.Payload) >= 8 {
						cols := int(uint32(req.Payload[0])<<24 | uint32(req.Payload[1])<<16 | uint32(req.Payload[2])<<8 | uint32(req.Payload[3]))
						rows := int(uint32(req.Payload[4])<<24 | uint32(req.Payload[5])<<16 | uint32(req.Payload[6])<<8 | uint32(req.Payload[7]))
						server.windowChanges <- [2]int{cols, rows}
					}
				default:
					_ = req.Reply(false, nil)
				}
			}
		}(channel, requests)
	}
}

func echoShell(ch ssh.Channel, server *sshTestServer) {
	buffer := make([]byte, 4096)
	var markerOnce sync.Once
	for {
		n, err := ch.Read(buffer)
		if n > 0 {
			chunk := append([]byte(nil), buffer[:n]...)
			select {
			case server.shellInputs <- chunk:
			default:
			}
			_, _ = ch.Write(chunk)
			if server.promptMarkerOnIntegration && bytes.Contains(chunk, []byte("__ds_o")) {
				markerOnce.Do(func() {
					_, _ = ch.Write([]byte(autocomplete.PromptStartMarker + "tester$ "))
				})
			}
		}
		if err != nil {
			return
		}
	}
}

// tailnet 경로가 있으면 raw 전송이 그 dialer 로 가야 한다. 여기서 안 넘기면 tailnet 안에만
// 있는 호스트에 붙지 못하고, 붙더라도 tailnet 밖의 동명 호스트에 붙는다.
func TestConnectUsesTheTailnetDialer(t *testing.T) {
	var gotID, gotName string
	dialCalled := false

	manager := sshsession.NewManagerWithConfig(
		func(protocol.Event) {},
		func(protocol.StreamFrame, []byte) {},
		sshsession.ManagerConfig{
			TCPDialTimeout: 50 * time.Millisecond,
			TailnetDial: func(tailnetID, expectedName string) (sshconn.DialFunc, error) {
				gotID, gotName = tailnetID, expectedName
				return func(context.Context, string, string) (net.Conn, error) {
					dialCalled = true
					return nil, errors.New("dial refused by the test")
				}, nil
			},
		},
	)

	err := manager.Connect("session-1", "req-1", protocol.ConnectPayload{
		Host:                 "server",
		Port:                 22,
		Username:             "root",
		AuthType:             "password",
		Password:             "x",
		TrustedHostKeyBase64: "AAAA",
		TailnetID:            "net-a",
		TailnetName:          "acme-corp.com",
	})

	if err == nil {
		t.Fatal("Connect() error = nil, want the dial failure")
	}
	if gotID != "net-a" || gotName != "acme-corp.com" {
		t.Errorf("TailnetDial got (%q, %q), want (net-a, acme-corp.com)", gotID, gotName)
	}
	if !dialCalled {
		t.Error("the tailnet dialer was never used — the connection went out directly")
	}
}

// 경로가 없으면 리졸버를 부르지도 않아야 한다. 부르면 일반 네트워크 연결마다 tailnet 조회가
// 붙고, 리졸버가 실수로 무언가를 잡으면 그 비용이 모든 연결에 실린다.
func TestConnectWithoutATailnetDoesNotAskForADialer(t *testing.T) {
	asked := false
	manager := sshsession.NewManagerWithConfig(
		func(protocol.Event) {},
		func(protocol.StreamFrame, []byte) {},
		sshsession.ManagerConfig{
			TCPDialTimeout: 50 * time.Millisecond,
			TailnetDial: func(tailnetID, expectedName string) (sshconn.DialFunc, error) {
				asked = true
				// 런타임은 빈 경로에 nil dialer 를 돌려준다.
				return nil, nil
			},
		},
	)

	_ = manager.Connect("session-1", "req-1", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 1,
		Username:             "root",
		AuthType:             "password",
		Password:             "x",
		TrustedHostKeyBase64: "AAAA",
	})

	if asked {
		t.Error("consulted TailnetDial for a host that does not use a tailnet")
	}
}

// dialer 를 만들 수 없으면(레지스트리 꺼짐, 알 수 없는 tailnet) 연결을 진행하면 안 된다 —
// 조용히 일반 네트워크로 나가면 사용자가 의도한 경로가 아니다.
func TestConnectFailsWhenTheTailnetDialerCannotBeBuilt(t *testing.T) {
	manager := sshsession.NewManagerWithConfig(
		func(protocol.Event) {},
		func(protocol.StreamFrame, []byte) {},
		sshsession.ManagerConfig{
			TCPDialTimeout: 50 * time.Millisecond,
			TailnetDial: func(string, string) (sshconn.DialFunc, error) {
				return nil, errors.New("tailnet support is not enabled")
			},
		},
	)

	err := manager.Connect("session-1", "req-1", protocol.ConnectPayload{
		Host:                 "server",
		Port:                 22,
		Username:             "root",
		AuthType:             "password",
		Password:             "x",
		TrustedHostKeyBase64: "AAAA",
		TailnetID:            "net-a",
	})

	if err == nil || !strings.Contains(err.Error(), "tailnet support is not enabled") {
		t.Fatalf("Connect() error = %v, want the dialer failure", err)
	}
}

func TestExecOnlyChannels(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()
	server.shellPath = "/bin/sh"
	started := make(chan bool, 1)
	release := make(chan struct{})
	server.execResponder = func(cmd string) (string, string, uint32, bool) {
		if strings.Contains(cmd, "slow") {
			started <- true
			<-release
		}
		return strings.Repeat("x", 300000), "done", 0, true
	}
	defer close(release)
	manager := sshsession.NewManager(func(protocol.Event) {}, func(protocol.StreamFrame, []byte) {})
	if err := manager.Connect("exec", "id", protocol.ConnectPayload{ExecOnly: true, Host: "127.0.0.1", Port: server.port(), Username: "tester", AuthType: "password", Password: "s3cret", TrustedHostKeyBase64: server.hostKeyBase64, Command: "ignored"}); err != nil {
		t.Fatal(err)
	}
	defer manager.Disconnect("exec")
	select {
	case r := <-server.sessionRequests:
		t.Fatalf("unexpected channel: %s", r)
	default:
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, _, _, _, e := manager.RunHostCommandContext(ctx, "exec", "slow", 5000); done <- e }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("not started")
	}
	cancel()
	select {
	case e := <-done:
		if e == nil {
			t.Fatal("cancel ignored")
		}
	case <-time.After(time.Second):
		t.Fatal("cancel timeout")
	}
	out, stderr, code, trunc, e := manager.RunHostCommand("exec", "fast", 5000)
	if e != nil || code != 0 || !trunc || len(out) != 256<<10 || stderr != "done" {
		t.Fatalf("output %d %q %d %v %v", len(out), stderr, code, trunc, e)
	}
}

// 상한(256KiB)을 넘은 스트림은 앞부분과 함께 끝부분(64KiB)과 실제 전체 길이가 온다 — MCP 가 진짜 마지막
// 줄을 보여 줄 수 있게. 다른 기능이 쓰는 앞부분·종료 코드·truncated 는 예전 그대로다.
func TestRunHostCommandResultKeepsTheEndOfLongOutput(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()
	server.shellPath = "/bin/sh"
	var builder strings.Builder
	last := ""
	for line := 0; builder.Len() < 16<<20; line++ {
		last = fmt.Sprintf("line %08d\n", line)
		builder.WriteString(last)
	}
	builder.WriteString("the real last line\n")
	stdout := builder.String()
	stderrOver := strings.Repeat("e", 256<<10) + "stderr end\n"
	stderrExact := strings.Repeat("e", 256<<10)
	server.execResponder = func(command string) (string, string, uint32, bool) {
		switch {
		case strings.Contains(command, "both-cut"):
			return stdout, stderrOver, 3, true
		case strings.Contains(command, "stdout-cut"):
			return stdout, stderrExact, 0, true
		case strings.Contains(command, "stderr-cut"):
			return "short stdout\n", stderrOver, 2, true
		}
		return "", "", 0, false
	}
	manager := sshsession.NewManager(func(protocol.Event) {}, func(protocol.StreamFrame, []byte) {})
	if err := manager.Connect("exec", "id", protocol.ConnectPayload{ExecOnly: true, Host: "127.0.0.1", Port: server.port(), Username: "tester", AuthType: "password", Password: "s3cret", TrustedHostKeyBase64: server.hostKeyBase64}); err != nil {
		t.Fatal(err)
	}
	defer manager.Disconnect("exec")

	cut := func(name, stream string, got sshcmd.HostCommandStream) {
		t.Helper()
		if !got.Truncated || got.Text != stream[:256<<10] || got.Tail != stream[len(stream)-64<<10:] || got.Bytes != int64(len(stream)) {
			t.Fatalf("%s: truncated=%v text=%d tail=%d bytes=%d (want %d)", name, got.Truncated, len(got.Text), len(got.Tail), got.Bytes, len(stream))
		}
	}
	both, err := manager.RunHostCommandResult(context.Background(), "exec", "both-cut", 30000)
	if err != nil || both.ExitCode != 3 || !both.Truncated() {
		t.Fatalf("both-cut: exit=%d truncated=%v err=%v", both.ExitCode, both.Truncated(), err)
	}
	cut("stdout", stdout, both.Stdout)
	cut("stderr", stderrOver, both.Stderr)
	if !strings.HasSuffix(both.Stdout.Tail, last+"the real last line\n") || !strings.HasSuffix(both.Stderr.Tail, "stderr end\n") {
		t.Fatalf("끝부분이 진짜 끝이 아니다: %q / %q", both.Stdout.Tail[len(both.Stdout.Tail)-40:], both.Stderr.Tail[len(both.Stderr.Tail)-20:])
	}

	// 상한에 딱 맞은 stderr 는 다 받은 것이다 — 다른 스트림이 잘렸어도 끝부분·길이를 싣지 않는다.
	one, err := manager.RunHostCommandResult(context.Background(), "exec", "stdout-cut", 30000)
	if err != nil || one.ExitCode != 0 || !one.Truncated() {
		t.Fatalf("stdout-cut: exit=%d truncated=%v err=%v", one.ExitCode, one.Truncated(), err)
	}
	cut("stdout", stdout, one.Stdout)
	if one.Stderr != (sshcmd.HostCommandStream{Text: stderrExact}) {
		t.Fatalf("stderr: truncated=%v text=%d tail=%d bytes=%d", one.Stderr.Truncated, len(one.Stderr.Text), len(one.Stderr.Tail), one.Stderr.Bytes)
	}

	// stderr 만 잘려도 마찬가지다 — 다 받은 stdout 은 끝부분·길이 없이 그대로다.
	errOnly, err := manager.RunHostCommandResult(context.Background(), "exec", "stderr-cut", 30000)
	if err != nil || errOnly.ExitCode != 2 || !errOnly.Truncated() {
		t.Fatalf("stderr-cut: exit=%d truncated=%v err=%v", errOnly.ExitCode, errOnly.Truncated(), err)
	}
	cut("stderr", stderrOver, errOnly.Stderr)
	if errOnly.Stdout != (sshcmd.HostCommandStream{Text: "short stdout\n"}) {
		t.Fatalf("stdout: %+v", errOnly.Stdout)
	}

	// 예전 API 는 같은 앞부분과 합친 truncated 를 그대로 준다 — 어느 스트림이 잘렸든.
	out, errOut, code, truncated, err := manager.RunHostCommand("exec", "stdout-cut", 30000)
	if err != nil || code != 0 || !truncated || out != stdout[:256<<10] || errOut != stderrExact {
		t.Fatalf("RunHostCommand: out=%d err=%d code=%d truncated=%v %v", len(out), len(errOut), code, truncated, err)
	}
	out, errOut, code, truncated, err = manager.RunHostCommand("exec", "stderr-cut", 30000)
	if err != nil || code != 2 || !truncated || out != "short stdout\n" || errOut != stderrOver[:256<<10] {
		t.Fatalf("RunHostCommand(stderr-cut): out=%d err=%d code=%d truncated=%v %v", len(out), len(errOut), code, truncated, err)
	}

	// 없는 세션은 종료 코드 없이 오류다.
	if missing, err := manager.RunHostCommandResult(context.Background(), "missing", "ls", 1000); err == nil || missing.ExitCode != -1 {
		t.Fatalf("missing session: %+v %v", missing, err)
	}
}

func TestExecOnlyLongCommand(t *testing.T) {
	if os.Getenv("DOLGATE_LONG_SSH_TEST") != "1" {
		t.Skip("opt-in wall clock integration")
	}
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()
	stopDrain := make(chan struct{})
	defer close(stopDrain)
	go func() {
		for {
			select {
			case <-stopDrain:
				return
			case <-server.globalRequests:
			}
		}
	}()
	server.shellPath = "/bin/sh"
	server.execResponder = func(cmd string) (string, string, uint32, bool) {
		time.Sleep(125 * time.Second)
		return "finished", "", 0, true
	}
	m := sshsession.NewManager(func(protocol.Event) {}, func(protocol.StreamFrame, []byte) {})
	if err := m.Connect("long", "id", protocol.ConnectPayload{ExecOnly: true, Host: "127.0.0.1", Port: server.port(), Username: "tester", AuthType: "password", Password: "s3cret", TrustedHostKeyBase64: server.hostKeyBase64}); err != nil {
		t.Fatal(err)
	}
	defer m.Disconnect("long")
	out, _, code, _, err := m.RunHostCommand("long", "long", 150000)
	if err != nil || code != 0 || out != "finished" {
		t.Fatal(err, code, out)
	}
}

// MCP 의 sudo: 비밀번호로 붙은 세션은 그 비밀번호를 sudo 에 한 번 되물린다. 거절되면 그 세션에서는 다시
// 내밀지 않는다 — 다음 요청은 원격에 비밀번호를 보내지 않고 바로 실패한다(pam_faillock 이 계정을 잠근다).
func TestRunHostCommandAsRootReplaysTheLoginPasswordOnce(t *testing.T) {
	for _, tc := range []struct {
		name     string
		accepted string
	}{
		{name: "accepted", accepted: "s3cret"},
		{name: "rejected", accepted: "another"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, _, cleanup := newSSHTestServer(t)
			defer cleanup()
			server.shellPath = "/bin/sh"
			marker := regexp.MustCompile(`__DOLGATE_SUDO_OK_[0-9a-f]{24}__`)
			// 바깥 로그인 셸은 sudo 를 부르기 전에 이 표식을 찍는다.
			reached := regexp.MustCompile(`__DOLGATE_SUDO_RUN_[0-9a-f]{24}__`)
			var mu sync.Mutex
			var inputs []string
			server.execInputResponder = func(command string, stdin []byte) (string, string, uint32, bool) {
				mark := marker.FindString(command)
				if mark == "" {
					return "", "", 0, false
				}
				ran := reached.FindString(command)
				mu.Lock()
				inputs = append(inputs, string(stdin))
				mu.Unlock()
				switch {
				case strings.Contains(command, "sudo -n --"):
					return ran, "sudo: a password is required\n", 1, true
				case string(stdin) == tc.accepted+"\n":
					return ran + mark + "uid=0\n", "", 0, true
				}
				return ran, "Sorry, try again.\n", 1, true
			}

			events := make(chan protocol.Event, 16)
			manager := sshsession.NewManager(func(event protocol.Event) {
				select {
				case events <- event:
				default:
				}
			}, func(_ protocol.StreamFrame, _ []byte) {})
			if err := manager.Connect("session-root", "req-root", protocol.ConnectPayload{
				Host:                 "127.0.0.1",
				Port:                 server.port(),
				Username:             "tester",
				AuthType:             "password",
				Password:             "s3cret",
				TrustedHostKeyBase64: server.hostKeyBase64,
				Cols:                 80,
				Rows:                 24,
			}); err != nil {
				t.Fatalf("connect failed: %v", err)
			}
			waitForEvent(t, events, protocol.EventConnected)

			run := func(typed string) (sshcmd.HostCommandResult, error) {
				return manager.RunHostCommandAsRoot(context.Background(), "session-root", "id -u", 5000, typed)
			}
			sent := func() string {
				mu.Lock()
				defer mu.Unlock()
				return strings.Join(inputs, "|")
			}
			first, err := run("")
			second, secondErr := run("")
			got := strings.Split(sent(), "|")
			if tc.accepted == "s3cret" {
				if err != nil || first.Stdout.Text != "uid=0\n" || first.ExitCode != 0 || secondErr != nil || second.Stdout.Text != "uid=0\n" {
					t.Fatalf("first=%+v err=%v second=%+v err=%v", first, err, second, secondErr)
				}
				if want := []string{"", "s3cret\n", "", "s3cret\n"}; strings.Join(got, "|") != strings.Join(want, "|") {
					t.Fatalf("inputs = %q, want %q", got, want)
				}
				return
			}
			if !errors.Is(err, sshcmd.ErrSudoRefused) || !strings.Contains(first.Stderr.Text, "Sorry") {
				t.Fatalf("first = %+v err = %v, want ErrSudoRefused with what sudo said", first, err)
			}
			if !errors.Is(secondErr, sshcmd.ErrSudoPasswordUnavailable) {
				t.Fatalf("second err = %v, want ErrSudoPasswordUnavailable", secondErr)
			}
			// 두 번째 요청은 sudo -n 만 해 보고 비밀번호는 보내지 않았다.
			if want := []string{"", "s3cret\n", ""}; strings.Join(got, "|") != strings.Join(want, "|") {
				t.Fatalf("inputs = %q, want %q", got, want)
			}

			// 사용자가 친 비밀번호: 틀리면 기억하지 않고, 맞으면 이 연결 동안 기억해 다음부터 묻지 않는다.
			if _, err := run("typo"); !errors.Is(err, sshcmd.ErrSudoRefused) {
				t.Fatalf("typed typo err = %v, want ErrSudoRefused", err)
			}
			if _, err := run(""); !errors.Is(err, sshcmd.ErrSudoPasswordUnavailable) {
				t.Fatalf("after a typo err = %v, want ErrSudoPasswordUnavailable", err)
			}
			if typed, err := run("another"); err != nil || typed.Stdout.Text != "uid=0\n" {
				t.Fatalf("typed = %+v err = %v", typed, err)
			}
			if later, err := run(""); err != nil || later.Stdout.Text != "uid=0\n" {
				t.Fatalf("later = %+v err = %v, want the remembered password", later, err)
			}
			want := "|s3cret\n||" + "|typo\n|" + "|" + "|another\n" + "|" + "|another\n"
			if got := sent(); got != want {
				t.Fatalf("inputs = %q, want %q", got, want)
			}
		})
	}
}

// 열린 세션은 자기 SSH 연결을 내준다(그 위에 SFTP 를 연다). 세션이 닫히면 함께 준 채널이 닫힌다. 없는 세션은
// 연결을 내주지 않는다.
func TestSessionClientHandsOutTheOpenConnectionUntilItCloses(t *testing.T) {
	server, _, cleanup := newSSHTestServer(t)
	defer cleanup()
	server.shellPath = "/bin/sh"

	events := make(chan protocol.Event, 16)
	manager := sshsession.NewManager(func(event protocol.Event) {
		select {
		case events <- event:
		default:
		}
	}, func(_ protocol.StreamFrame, _ []byte) {})
	if _, _, err := manager.SessionClient("missing"); err == nil {
		t.Fatalf("a missing session must not hand out a connection")
	}
	if err := manager.Connect("session-client", "req-client", protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.port(),
		Username:             "tester",
		AuthType:             "password",
		Password:             "s3cret",
		TrustedHostKeyBase64: server.hostKeyBase64,
		Cols:                 80,
		Rows:                 24,
	}); err != nil {
		t.Fatalf("connect failed: %v", err)
	}
	waitForEvent(t, events, protocol.EventConnected)

	client, closed, err := manager.SessionClient("session-client")
	if err != nil || client == nil || closed == nil {
		t.Fatalf("client=%v closed=%v err=%v", client, closed, err)
	}
	extra, err := client.NewSession()
	if err != nil {
		t.Fatalf("open a channel on the session's connection: %v", err)
	}
	_ = extra.Close()
	select {
	case <-closed:
		t.Fatalf("closed before the session closed")
	default:
	}

	if err := manager.Disconnect("session-client"); err != nil {
		t.Fatalf("disconnect: %v", err)
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatalf("the channel did not close with the session")
	}
}
