package sftp

import (
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	pkgsftp "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/sftpclient"
)

// gate 는 닫혀 있는 동안 지나가려는 쪽을 세워 둔다.
type gate struct {
	mu   sync.Mutex
	open chan struct{}
}

func newGate() *gate {
	opened := make(chan struct{})
	close(opened)
	return &gate{open: opened}
}

func (g *gate) shut() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.open = make(chan struct{})
}

func (g *gate) lift() {
	g.mu.Lock()
	defer g.mu.Unlock()
	select {
	case <-g.open:
	default:
		close(g.open)
	}
}

// pass 는 문이 열릴 때까지, 또는 지나가려던 쪽이 닫힐 때까지 기다린다(진짜 소켓의 쓰기도 닫으면 풀린다).
func (g *gate) pass(closed <-chan struct{}) {
	g.mu.Lock()
	open := g.open
	g.mu.Unlock()
	select {
	case <-open:
	case <-closed:
	}
}

type gatedStream struct {
	io.ReadWriteCloser
	gate *gate
}

func (s gatedStream) Write(p []byte) (int, error) {
	s.gate.pass(nil)
	return s.ReadWriteCloser.Write(p)
}

// stallable 은 두 가지로 멈출 수 있는 SFTP 서버와 거기 붙은 끝점이다. wire 를 닫으면 선이 뽑힌 것처럼 아무것도 오가지 않고, answers 를
// 닫으면 SSH 는 살아 있는데 SFTP 만 답하지 않는다.
type stallable struct {
	service *Service
	events  chan protocol.Event
	wire    *gate
	answers *gate
	root    string
	client  *ssh.Client
	sftp    *sftpclient.Client
}

func newStallable(t *testing.T, timing transferWatchTiming) *stallable {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fixture serves the host file system as the remote")
	}
	previous := defaultTransferWatchTiming
	defaultTransferWatchTiming = timing
	t.Cleanup(func() { defaultTransferWatchTiming = previous })

	fixture := &stallable{
		events:  make(chan protocol.Event, 4096),
		wire:    newGate(),
		answers: newGate(),
		root:    t.TempDir(),
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(signer)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		if raw, err := listener.Accept(); err == nil {
			fixture.serve(throughGate(raw, fixture.wire), config)
		}
	}()
	near, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	conn, chans, reqs, err := ssh.NewClientConn(throughGate(near, fixture.wire), "fixture", &ssh.ClientConfig{
		User:            "tester",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}
	client := ssh.NewClient(conn, chans, reqs)
	wire, _, _, err := openSFTP(client)
	if err != nil {
		t.Fatalf("open sftp: %v", err)
	}

	fixture.service = New(func(event protocol.Event) { fixture.events <- event })
	fixture.client, fixture.sftp = client, wire
	fixture.service.endpoints["remote"] = &endpointHandle{client: client, sftp: wire.Client, wire: wire}
	t.Cleanup(func() {
		fixture.wire.lift()
		fixture.answers.lift()
		fixture.service.Shutdown()
		_ = near.Close()
	})
	return fixture
}

type gatedConn struct {
	net.Conn
	gate   *gate
	once   *sync.Once
	closed chan struct{}
}

func throughGate(conn net.Conn, gate *gate) gatedConn {
	return gatedConn{Conn: conn, gate: gate, once: &sync.Once{}, closed: make(chan struct{})}
}

func (c gatedConn) Write(p []byte) (int, error) {
	c.gate.pass(c.closed)
	return c.Conn.Write(p)
}

func (c gatedConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func (s *stallable) serve(raw net.Conn, config *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(reqs)
	for newChannel := range chans {
		channel, requests, err := newChannel.Accept()
		if err != nil {
			return
		}
		go func() {
			for request := range requests {
				_ = request.Reply(request.Type == "subsystem", nil)
			}
		}()
		server, err := pkgsftp.NewServer(gatedStream{ReadWriteCloser: channel, gate: s.answers})
		if err != nil {
			return
		}
		go func() { _ = server.Serve() }()
	}
}

// startUpload 는 큰 파일을 올리기 시작하고, 몇 바이트라도 옮길 때까지 기다린다.
func (s *stallable) startUpload(t *testing.T, size int64) {
	t.Helper()
	source := filepath.Join(t.TempDir(), "big.bin")
	file, err := os.Create(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(size); err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	if err := s.service.StartTransfer("job", protocol.SFTPTransferStartPayload{
		Source:             protocol.TransferEndpointPayload{Kind: "local", Path: filepath.Dir(source)},
		Target:             protocol.TransferEndpointPayload{Kind: "remote", EndpointID: "remote", Path: s.root},
		Items:              []protocol.TransferItemPayload{{Name: "big.bin", Path: source, Size: size}},
		ConflictResolution: "overwrite",
	}); err != nil {
		t.Fatalf("StartTransfer: %v", err)
	}
	s.expect(t, "the first bytes", 5*time.Second, func(event protocol.Event) bool {
		payload, ok := event.Payload.(protocol.SFTPTransferProgressPayload)
		return ok && payload.BytesCompleted > 0
	})
}

func (s *stallable) expect(t *testing.T, what string, within time.Duration, match func(protocol.Event) bool) protocol.Event {
	t.Helper()
	deadline := time.After(within)
	for {
		select {
		case event := <-s.events:
			if match(event) {
				return event
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func ofType(expected protocol.EventType) func(protocol.Event) bool {
	return func(event protocol.Event) bool { return event.Type == expected }
}

const bigUpload = 512 << 20

var quickWatch = transferWatchTiming{
	interval:     40 * time.Millisecond,
	probeTimeout: 40 * time.Millisecond,
	maxFailures:  3,
	stall:        300 * time.Millisecond,
	cancelGrace:  50 * time.Millisecond,
}

// 서버가 멈춘 채 취소하면 바로 취소됐다고 알리고, 나중에 다시 이어져도 그 전송의 소식은 더 나오지 않는다.
func TestCancelEndsATransferWhoseServerStoppedAnswering(t *testing.T) {
	timing := defaultTransferWatchTiming
	timing.cancelGrace = 50 * time.Millisecond
	fixture := newStallable(t, timing)
	fixture.startUpload(t, bigUpload)

	fixture.wire.shut()
	time.Sleep(30 * time.Millisecond)
	if err := fixture.service.CancelTransfer("job"); err != nil {
		t.Fatal(err)
	}
	fixture.expect(t, "the cancellation", time.Second, ofType(protocol.EventSFTPTransferCancelled))

	fixture.wire.lift()
	time.Sleep(300 * time.Millisecond)
	for {
		select {
		case event := <-fixture.events:
			if event.JobID == "job" {
				t.Fatalf("the cancelled transfer spoke again: %+v", event)
			}
			continue
		default:
		}
		break
	}
}

// 선이 뽑힌 연결. 끝없이 "전송 중" 이 아니라 연결 끊김으로 끝난다.
func TestTransferFailsWhenTheConnectionGoesSilent(t *testing.T) {
	timing := quickWatch
	timing.stall = time.Minute
	fixture := newStallable(t, timing)
	fixture.startUpload(t, bigUpload)

	fixture.wire.shut()
	failed := fixture.expect(t, "the failure", 5*time.Second, ofType(protocol.EventSFTPTransferFailed))
	if code := failed.Payload.(protocol.SFTPTransferProgressPayload).ErrorCode; code != transferErrorConnectionLost {
		t.Fatalf("error code = %q, want %q", code, transferErrorConnectionLost)
	}
}

// SSH 는 살아 있는데 SFTP 서버만 멈춘 경우. 그것도 끝난다.
func TestTransferFailsWhenOnlySFTPStopsAnswering(t *testing.T) {
	fixture := newStallable(t, quickWatch)
	fixture.startUpload(t, bigUpload)

	fixture.answers.shut()
	failed := fixture.expect(t, "the failure", 5*time.Second, ofType(protocol.EventSFTPTransferFailed))
	if code := failed.Payload.(protocol.SFTPTransferProgressPayload).ErrorCode; code != transferErrorConnectionLost {
		t.Fatalf("error code = %q, want %q", code, transferErrorConnectionLost)
	}
	// 연결은 멀쩡하므로 닫지 않는다 — 열어 둔 화면이 끊기지 않게.
	fixture.answers.lift()
	if _, err := fixture.service.endpoints["remote"].sftp.Stat(fixture.root); err != nil {
		t.Fatalf("the connection was closed although it was alive: %v", err)
	}
}

// 멈췄다 이어지기를 되풀이해도, 조금씩이라도 오가면 끝까지 간다.
func TestSlowTransferIsNotMistakenForAStalledOne(t *testing.T) {
	fixture := newStallable(t, quickWatch)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			fixture.answers.shut()
			time.Sleep(120 * time.Millisecond)
			fixture.answers.lift()
			time.Sleep(10 * time.Millisecond)
		}
	}()
	fixture.startUpload(t, 32<<20)
	event := fixture.expect(t, "the end of the transfer", 30*time.Second, func(event protocol.Event) bool {
		return event.Type == protocol.EventSFTPTransferCompleted || event.Type == protocol.EventSFTPTransferFailed
	})
	if event.Type != protocol.EventSFTPTransferCompleted {
		t.Fatalf("a slow transfer was given up: %+v", event.Payload)
	}
}

// 답 없는 목록 읽기가 앞에 있어도 끊기가 연결을 닫는다. 예전에는 그 뒤에 줄을 선 채 연결이 남았다.
func TestDisconnectReleasesARequestTheServerNeverAnswered(t *testing.T) {
	fixture := newStallable(t, defaultTransferWatchTiming)
	fixture.wire.shut()
	listed := make(chan struct{})
	go func() {
		defer close(listed)
		_ = fixture.service.List("remote", "req-list", protocol.SFTPListPayload{Path: fixture.root})
	}()
	time.Sleep(30 * time.Millisecond)

	fixture.service.CancelInFlight("remote")
	select {
	case <-listed:
	case <-time.After(4 * time.Second):
		t.Fatal("the unanswered request is still waiting after the disconnect")
	}
}

// 밖에서 연 SFTP(폰의 탭)는 전송이 끊김으로 실패해도 닫지 않는다. 잠깐 멈췄던 연결이 돌아오면 그 탭에서 이어 쓴다.
func TestAFailedTransferLeavesAnAdoptedSessionOpen(t *testing.T) {
	fixture := newStallable(t, quickWatch)
	fixture.service.Adopt("remote", fixture.client, fixture.sftp)
	fixture.startUpload(t, bigUpload)
	fixture.wire.shut()
	fixture.expect(t, "failure", 5*time.Second, ofType(protocol.EventSFTPTransferFailed))
	fixture.wire.lift()
	if _, err := fixture.sftp.ReadDir(fixture.root); err != nil {
		t.Errorf("the session no longer works: %v", err)
	}
}
