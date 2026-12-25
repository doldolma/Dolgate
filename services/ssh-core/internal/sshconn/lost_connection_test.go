package sshconn

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/silentserver"
)

// silentAfterLogin 은 로그인까지만 받아 주는 서버에 붙은 연결이다. 랜선이 뽑힌 것과 같은 모양이다 — 끊겼다는 소식이 오지 않는다.
func silentAfterLogin(t *testing.T) *ssh.Client {
	t.Helper()
	server := silentserver.Start(t)
	client, err := ssh.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(server.Port)), &ssh.ClientConfig{
		User:            "tester",
		Auth:            []ssh.AuthMethod{ssh.Password("pw")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func TestWaitUntilLostNoticesAServerThatHangsUp(t *testing.T) {
	server := newJumpTestServer(t, "tester", "pw", "target")
	client, err := DialClient(context.Background(), server.target("tester", "pw"), DefaultConfig, nil)
	if err != nil {
		t.Fatalf("DialClient: %v", err)
	}
	time.AfterFunc(20*time.Millisecond, func() { _ = client.Conn.Close() })
	if err := WaitUntilLost(client, make(chan struct{})); err == nil {
		t.Fatal("WaitUntilLost() = nil, want the reason the connection ended")
	}
}

func TestWaitUntilLostNoticesAServerThatStopsAnswering(t *testing.T) {
	client := silentAfterLogin(t)
	started := time.Now()
	err := waitUntilLost(client, make(chan struct{}), 20*time.Millisecond, 20*time.Millisecond, 3)
	if err == nil || !strings.Contains(err.Error(), "keepalive failed after 3 attempts") {
		t.Fatalf("waitUntilLost() = %v, want a keepalive failure", err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("took %v to notice", elapsed)
	}
}

func TestWaitUntilLostEndsQuietlyWhenWeStop(t *testing.T) {
	client := silentAfterLogin(t)
	stop := make(chan struct{})
	time.AfterFunc(20*time.Millisecond, func() { close(stop) })
	if err := WaitUntilLost(client, stop); err != nil {
		t.Fatalf("WaitUntilLost() = %v after stop, want nil", err)
	}
}

// 점프 호스트 너머의 대상이 꺼져 있거나 방화벽에 막히면, 가운데 서버는 몇 분 동안 아무 말이 없다.
func TestDialThroughGivesUpOnATargetThatNeverAnswers(t *testing.T) {
	jump := silentAfterLogin(t)
	started := time.Now()
	_, err := DialThrough(context.Background(), jump, "10.0.0.9:22", 50*time.Millisecond)
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("DialThrough() = %v, want a deadline error", err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("took %v to give up", elapsed)
	}
}

func TestDialThroughStopsWhenTheTabIsClosed(t *testing.T) {
	jump := silentAfterLogin(t)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	if _, err := DialThrough(ctx, jump, "10.0.0.9:22", time.Minute); !errors.Is(err, context.Canceled) {
		t.Fatalf("DialThrough() = %v, want context.Canceled", err)
	}
}

// 점프 너머의 포트는 열렸는데 아무 말이 없는 대상. 직접 붙을 때처럼 끝나야 한다.
func TestDialClientGivesUpOnASilentTargetBehindAJumpHost(t *testing.T) {
	jump := newJumpTestServer(t, "jumper", "jump-pw", "jump")
	host, port := startSilentTestServer(t)
	hostSigner, _ := generateTestKeyPair(t)
	target := Target{
		Host: host, Port: port, Username: "user", AuthType: "password", Password: "pw",
		TrustedHostKeyBase64: encodeHostKey(hostSigner),
	}
	jumpTarget := jump.target("jumper", "jump-pw")
	target.Jump = &jumpTarget

	config := DefaultConfig
	config.HandshakeStallTimeout = 200 * time.Millisecond
	started := time.Now()
	_, err := DialClient(context.Background(), target, config, nil)
	if err == nil {
		t.Fatal("connected to a target that never spoke")
	}
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("DialClient() = %v, want a deadline error", err)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatalf("took %v to give up", elapsed)
	}
}

// 데드라인을 못 거는 conn 도 조용하면 닫히고, 바이트가 흐르는 동안에는 닫히지 않는다.
func TestStallGuardTimesConnsWithoutDeadlines(t *testing.T) {
	near, far := net.Pipe()
	defer far.Close()
	guard := newStallGuard(60 * time.Millisecond)
	conn := guard.Wrap(&noDeadlineConn{Conn: near})

	go func() {
		for range 6 {
			time.Sleep(25 * time.Millisecond)
			_, _ = far.Write([]byte("x"))
		}
	}()
	buffer := make([]byte, 1)
	for read := range 6 {
		if _, err := conn.Read(buffer); err != nil {
			t.Fatalf("read %d failed while bytes were flowing: %v", read, err)
		}
	}
	if _, err := conn.Read(buffer); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("read after silence = %v, want a deadline error", err)
	}
}

// 사람을 기다리는 동안과 핸드셰이크가 끝난 뒤에는 조용해도 닫지 않는다.
func TestStallGuardTimerStopsWhilePausedAndAfterRelease(t *testing.T) {
	near, far := net.Pipe()
	defer far.Close()
	guard := newStallGuard(40 * time.Millisecond)
	conn := guard.Wrap(&noDeadlineConn{Conn: near})

	read := make(chan error, 1)
	go func() {
		_, err := conn.Read(make([]byte, 1))
		read <- err
	}()
	time.Sleep(10 * time.Millisecond)
	guard.Pause()
	time.Sleep(100 * time.Millisecond)
	guard.Resume()
	guard.Release()
	time.Sleep(100 * time.Millisecond)
	select {
	case err := <-read:
		t.Fatalf("the read ended while nobody was meant to be timed: %v", err)
	default:
	}
	_, _ = far.Write([]byte("x"))
	if err := <-read; err != nil {
		t.Fatalf("read = %v after release", err)
	}
}

// 답 없는 에이전트. 목록도 서명도 끝없이 기다리지 않고, 기다리는 동안 서버 정지 감시는 멈춰 있다.
func TestAgentWaitGivesUpOnASilentAgent(t *testing.T) {
	near, far := net.Pipe()
	defer far.Close()
	wait := agentWait{}
	err := wait.ask(near, 30*time.Millisecond, func() error {
		_, err := near.Read(make([]byte, 1))
		return err
	})
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("ask() = %v, want a deadline error", err)
	}

	near, far = net.Pipe()
	defer far.Close()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	err = agentWait{ctx: ctx}.ask(near, time.Minute, func() error {
		_, err := near.Read(make([]byte, 1))
		return err
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ask() after closing the tab = %v, want context.Canceled", err)
	}
}

func TestAgentApprovalPausesTheStallGuard(t *testing.T) {
	signer, _ := generateTestKeyPair(t)
	guard := newStallGuard(time.Minute)
	slow := &slowSigner{AlgorithmSigner: signer.(ssh.AlgorithmSigner), signing: func() {
		guard.mu.Lock()
		defer guard.mu.Unlock()
		if guard.paused != 1 {
			t.Errorf("the stall guard kept counting while a person was approving")
		}
	}}
	wrapped := agentWait{guard: guard}.approvals(io.NopCloser(strings.NewReader("")), []ssh.Signer{slow})
	if _, err := wrapped[0].(ssh.AlgorithmSigner).SignWithAlgorithm(nil, []byte("data"), ""); err != nil {
		t.Fatalf("SignWithAlgorithm: %v", err)
	}
	if guard.paused != 0 {
		t.Fatal("the stall guard was not resumed")
	}
}

type slowSigner struct {
	ssh.AlgorithmSigner
	signing func()
}

func (s *slowSigner) SignWithAlgorithm(_ io.Reader, _ []byte, _ string) (*ssh.Signature, error) {
	s.signing()
	return &ssh.Signature{}, nil
}
