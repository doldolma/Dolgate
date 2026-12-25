package sshcmd

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// collected 는 OutputStream 이 내보낸 조각을 모은다.
type collected struct {
	mu      sync.Mutex
	chunks  []string
	streams [2]bytes.Buffer
	skipped [2]int64
}

func (c *collected) emit(stream int, data []byte, skipped int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.chunks = append(c.chunks, string(data))
	c.streams[stream].Write(data)
	c.skipped[stream] += skipped
}

func (c *collected) text(stream int) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.streams[stream].String()
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("기다렸지만 오지 않았다: %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// 모인 출력은 명령이 끝나기 전에도 조금씩 나간다. Close 는 남은 것을 내보내고, 그 뒤의 출력은 버린다.
func TestOutputStreamSendsOutputWhileTheCommandRuns(t *testing.T) {
	var got collected
	stream := NewOutputStream(got.emit)
	_, _ = stream.Writer(StreamStdout).Write([]byte("one "))
	waitUntil(t, "첫 조각", func() bool { return got.text(StreamStdout) == "one " })
	_, _ = stream.Writer(StreamStdout).Write([]byte("two"))
	_, _ = stream.Writer(StreamStderr).Write([]byte("oops"))
	stream.Close()
	if got.text(StreamStdout) != "one two" || got.text(StreamStderr) != "oops" {
		t.Fatalf("stdout %q stderr %q", got.text(StreamStdout), got.text(StreamStderr))
	}
	_, _ = stream.Writer(StreamStdout).Write([]byte("late"))
	stream.Close()
	if got.text(StreamStdout) != "one two" {
		t.Fatalf("닫은 뒤의 출력이 나갔다: %q", got.text(StreamStdout))
	}
}

// 한 번에 내보낼 양을 넘으면 오래된 것부터 버리고 그 양을 함께 알린다 — 가장 최근 출력이 남는다.
func TestOutputStreamSkipsTheOldestWhenItCannotKeepUp(t *testing.T) {
	var got collected
	stream := NewOutputStream(got.emit)
	data := strings.Repeat("a", 10) + strings.Repeat("b", streamPendingLimit)
	_, _ = stream.Writer(StreamStdout).Write([]byte(data))
	stream.Close()
	if got.skipped[StreamStdout] != 10 || got.text(StreamStdout) != strings.Repeat("b", streamPendingLimit) {
		t.Fatalf("skipped %d, kept %d bytes starting %q", got.skipped[StreamStdout], len(got.text(StreamStdout)), got.text(StreamStdout)[:3])
	}
}

// sudo 로 감싼 명령은 표식(조각 사이에서 갈려도)이 지나간 뒤의 출력만 흘린다. 그 앞의 stdout(로그인 설정, 바깥
// 표식)과 stderr(sudo 의 말)는 흘리지 않는다. 비밀번호는 조각 경계에 걸쳐도 가린다.
func TestSudoGateStreamsOnlyWhatTheCommandPrinted(t *testing.T) {
	var got collected
	stream := NewOutputStream(got.emit)
	gate := newSudoGate(stream, "__OK__", "hunter2")
	w := gate.writers()
	_, _ = w[1].Write([]byte("sudo: a password is required\n"))
	_, _ = w[0].Write([]byte("motd\n__RUN____O"))
	_, _ = w[0].Write([]byte("K__result hun"))
	_, _ = w[0].Write([]byte("ter2 done\n"))
	_, _ = w[1].Write([]byte("warning\n"))
	gate.finish()
	stream.Close()
	if out := got.text(StreamStdout); out != "result *** done\n" {
		t.Fatalf("stdout %q", out)
	}
	if errout := got.text(StreamStderr); errout != "warning\n" {
		t.Fatalf("stderr %q", errout)
	}
}

// 표식이 오지 않는 시도(sudo 가 명령을 시작하지 못했다)는 아무것도 흘리지 않는다. 표식을 기다리며 붙잡아 두는 양에도
// 끝이 있다.
func TestSudoGateStreamsNothingWithoutTheMarker(t *testing.T) {
	var got collected
	stream := NewOutputStream(got.emit)
	gate := newSudoGate(stream, "__OK__", "")
	w := gate.writers()
	_, _ = w[0].Write([]byte(strings.Repeat("x", sudoGateLimit+1)))
	_, _ = w[0].Write([]byte("__OK__late"))
	_, _ = w[1].Write([]byte("sudo: 1 incorrect password attempt\n"))
	gate.finish()
	stream.Close()
	if got.text(StreamStdout) != "" || got.text(StreamStderr) != "" {
		t.Fatalf("stdout %q stderr %q", got.text(StreamStdout), got.text(StreamStderr))
	}
	if newSudoGate(nil, "__OK__", "").writers() != [2]io.Writer{} {
		t.Fatal("스트림이 없으면 흘릴 쓰기도 없다")
	}
}

// sudo 로 돌린 명령도 흘린다 — 비밀번호 없이 해 본 첫 시도(sudo 가 "비밀번호가 필요하다" 고 남긴다)와 표식은 빼고,
// 비밀번호를 넣은 시도에서 명령이 찍은 것만. 최종 결과는 예전과 같다.
func TestCaptureAsRootStreamsOnlyTheCommandOutput(t *testing.T) {
	fake := &fakeSudo{password: "s3cret", before: "motd\n", stdout: "done\n"}
	client := startFakeSudo(t, fake)
	var got collected
	stream := NewOutputStream(got.emit)
	stdout, _, err := CaptureAsRoot(WithOutputStream(context.Background(), stream), client, "systemctl restart app",
		login("s3cret").Take, 1024, 256)
	stream.Close()
	if err != nil || string(stdout.Head) != "motd\ndone\n" {
		t.Fatalf("result %q %v", stdout.Head, err)
	}
	if got.text(StreamStdout) != "done\n" || got.text(StreamStderr) != "" {
		t.Fatalf("streamed stdout %q stderr %q", got.text(StreamStdout), got.text(StreamStderr))
	}
}

// fakeRemote 는 exec 하나를 흉내 내는 SSH 서버다. run 이 그 채널에 쓰고, 받은 signal 요청은 signals 로 온다. 채널을 더 열어
// 주지 않으므로(MaxSessions 1) 명령을 직접 찾아 멈추는 길은 없다 — 그 길은 stop_test.go 가 본다.
type fakeRemote struct {
	run func(channel ssh.Channel, signals <-chan string)
	mu  sync.Mutex
	got []string
}

func (f *fakeRemote) signals() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.got...)
}

func startFakeRemote(t *testing.T, fake *fakeRemote) *ssh.Client {
	t.Helper()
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
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			raw, err := listener.Accept()
			if err != nil {
				return
			}
			go fake.serve(raw, config)
		}
	}()
	client, err := ssh.Dial("tcp", listener.Addr().String(), &ssh.ClientConfig{
		User:            "tester",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func (f *fakeRemote) serve(raw net.Conn, config *ssh.ServerConfig) {
	conn, channels, requests, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	defer conn.Close()
	go ssh.DiscardRequests(requests)
	opened := false
	for newChannel := range channels {
		if opened {
			_ = newChannel.Reject(ssh.ResourceShortage, "one session only")
			continue
		}
		opened = true
		channel, channelRequests, err := newChannel.Accept()
		if err != nil {
			continue
		}
		go func() {
			defer channel.Close()
			signals := make(chan string, 4)
			started := false
			for request := range channelRequests {
				switch {
				case request.Type == "exec" && !started:
					started = true
					_ = request.Reply(true, nil)
					go f.run(channel, signals)
				case request.Type == "signal":
					var payload struct{ Signal string }
					_ = ssh.Unmarshal(request.Payload, &payload)
					f.mu.Lock()
					f.got = append(f.got, payload.Signal)
					f.mu.Unlock()
					signals <- payload.Signal
				default:
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
				}
			}
		}()
	}
}

func exitWith(channel ssh.Channel, status uint32) {
	_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
	_ = channel.Close()
}

// 출력 스트림을 단 명령은 끝나기 전에도 출력이 나간다. 최종 결과는 예전처럼 전부 담는다.
func TestCaptureStreamsOutputBeforeTheCommandEnds(t *testing.T) {
	release := make(chan struct{})
	client := startFakeRemote(t, &fakeRemote{run: func(channel ssh.Channel, _ <-chan string) {
		_, _ = channel.Write([]byte("first\n"))
		<-release
		_, _ = channel.Write([]byte("second\n"))
		_, _ = channel.Stderr().Write([]byte("done\n"))
		exitWith(channel, 0)
	}})
	var got collected
	stream := NewOutputStream(got.emit)
	ctx := WithOutputStream(context.Background(), stream)
	type result struct {
		stdout, stderr CapturedOutput
		err            error
	}
	finished := make(chan result, 1)
	go func() {
		stdout, stderr, err := Capture(ctx, client, "anything", 1024, 1024)
		finished <- result{stdout, stderr, err}
	}()
	waitUntil(t, "끝나기 전의 출력", func() bool { return got.text(StreamStdout) == "first\n" })
	close(release)
	r := <-finished
	stream.Close()
	if r.err != nil || string(r.stdout.Head) != "first\nsecond\n" || string(r.stderr.Head) != "done\n" {
		t.Fatalf("result %q %q %v", r.stdout.Head, r.stderr.Head, r.err)
	}
	if got.text(StreamStdout) != "first\nsecond\n" || got.text(StreamStderr) != "done\n" {
		t.Fatalf("streamed %q %q", got.text(StreamStdout), got.text(StreamStderr))
	}
}

// 명령을 직접 찾아 멈출 수 없는 서버에는 멈추라는 신호를 보낸다. 그 신호로 원격 명령이 끝나면 멈춘 것을 확인한 것이다.
func TestCaptureSignalsTheCommandToStopWhenCancelled(t *testing.T) {
	fake := &fakeRemote{run: func(channel ssh.Channel, signals <-chan string) {
		_, _ = channel.Write([]byte("working\n"))
		<-signals
		_, _ = channel.SendRequest("exit-signal", false, ssh.Marshal(struct {
			Signal     string
			CoreDumped bool
			Error      string
			Lang       string
		}{Signal: "TERM"}))
		_ = channel.Close()
	}}
	client := startFakeRemote(t, fake)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(200 * time.Millisecond)
		cancel()
	}()
	stdout, _, err := Capture(ctx, client, "sleep 600", 1024, 1024)
	var stopped *StoppedError
	if !errors.As(err, &stopped) || !stopped.Stopped || !errors.Is(err, context.Canceled) || err.Error() != context.Canceled.Error() {
		t.Fatalf("err %#v", err)
	}
	if string(stdout.Head) != "working\n" {
		t.Fatalf("멈추기 전 출력 %q", stdout.Head)
	}
	if got := fake.signals(); len(got) != 1 || got[0] != "TERM" {
		t.Fatalf("signals %v", got)
	}
}

// 신호를 받지 않는 서버는 잠깐 기다린 뒤 채널을 닫는다. 멈췄는지는 모른다.
func TestCaptureClosesWhenTheServerIgnoresTheSignal(t *testing.T) {
	hold := make(chan struct{})
	t.Cleanup(func() { close(hold) })
	client := startFakeRemote(t, &fakeRemote{run: func(channel ssh.Channel, _ <-chan string) {
		<-hold
	}})
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, _, err := Capture(ctx, client, "sleep 600", 1024, 1024)
	var stopped *StoppedError
	if !errors.As(err, &stopped) || stopped.Stopped || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err %#v", err)
	}
	if elapsed := time.Since(started); elapsed > cancelGrace+2*time.Second {
		t.Fatalf("너무 오래 기다렸다: %s", elapsed)
	}
}
