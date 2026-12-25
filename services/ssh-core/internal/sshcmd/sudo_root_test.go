package sshcmd

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// fakeSudo 는 sudo 를 흉내 내는 SSH 서버다. 받은 스크립트를 셸로 돌리지 않는다 — 테스트가 이 컴퓨터의
// 진짜 sudo 를 부를 길을 아예 두지 않는다. 스크립트의 셸 인용은 TestRootScriptRunsTheCommandAfterTheMarker
// 가 sudo 대신 env 로 확인한다.
type fakeSudo struct {
	// password 가 비어 있으면 비밀번호 없이 허용한다(NOPASSWD).
	password string
	// before 는 표식보다 먼저 찍는 것(바깥 로그인 설정의 출력), stdout·status 는 명령의 출력과 종료 코드다.
	before string
	stdout string
	status uint32
	// stall 이 있으면 sudo -n 이 그만큼 기다렸다가 답한다. stallPassword 는 sudo -S 가 그렇다.
	stall         time.Duration
	stallPassword time.Duration
	// hijacked 는 로그인 설정이 다른 셸로 갈아타는 호스트다(.profile 의 exec zsh) — 우리 스크립트는 돌지 않고, 그 셸이
	// stdin 을 명령으로 읽는다. noSudo 는 sudo 가 없는 호스트다.
	hijacked bool
	noSudo   bool

	mu    sync.Mutex
	execs []fakeExec
}

type fakeExec struct {
	command string
	stdin   string
}

var fakeMarker = regexp.MustCompile(`__DOLGATE_SUDO_OK_[0-9a-f]{24}__`)
var fakeRan = regexp.MustCompile(`__DOLGATE_SUDO_RUN_[0-9a-f]{24}__`)

func (f *fakeSudo) handle(command string, stdin []byte) (string, string, uint32) {
	f.mu.Lock()
	f.execs = append(f.execs, fakeExec{command: command, stdin: string(stdin)})
	f.mu.Unlock()
	if f.hijacked {
		if len(stdin) > 0 {
			line, _, _ := strings.Cut(string(stdin), "\n")
			return "", "zsh: command not found: " + line + "\n", 127
		}
		return "", "", 0
	}
	// 바깥 로그인 셸이 우리 스크립트를 돌리면 sudo 를 부르기 전에 표식을 찍는다.
	reached := f.before + fakeRan.FindString(command)
	if f.noSudo {
		return reached, "sh: 1: sudo: not found\n", 127
	}
	started := reached + fakeMarker.FindString(command) + f.stdout
	switch {
	case strings.Contains(command, "sudo -n --"):
		if f.stall > 0 {
			time.Sleep(f.stall)
		}
		if f.password == "" {
			return started, "", f.status
		}
		return reached, "sudo: a password is required\n", 1
	case strings.Contains(command, "sudo -S -p"):
		if f.stallPassword > 0 {
			time.Sleep(f.stallPassword)
		}
		line, _, _ := strings.Cut(string(stdin), "\n")
		if f.password == "" || line == f.password {
			return started, "", f.status
		}
		return reached, "Sorry, try again.\nsudo: 1 incorrect password attempt\n", 1
	}
	return "", "unexpected command\n", 127
}

func (f *fakeSudo) calls() []fakeExec {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeExec(nil), f.execs...)
}

// passwordCalls 는 비밀번호를 넣은 시도(sudo -S) 수다.
func (f *fakeSudo) passwordCalls() int {
	count := 0
	for _, call := range f.calls() {
		if strings.Contains(call.command, "sudo -S -p") {
			count++
		}
	}
	return count
}

// login 은 접속 비밀번호를 기억한 연결이다.
func login(password string) *SudoMemory {
	memory := &SudoMemory{}
	memory.SetLogin("password", password)
	return memory
}

func startFakeSudo(t *testing.T, fake *fakeSudo) *ssh.Client {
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

func (f *fakeSudo) serve(raw net.Conn, config *ssh.ServerConfig) {
	conn, channels, requests, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	defer conn.Close()
	go ssh.DiscardRequests(requests)
	for newChannel := range channels {
		if newChannel.ChannelType() != "session" {
			_ = newChannel.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		channel, channelRequests, err := newChannel.Accept()
		if err != nil {
			continue
		}
		go func() {
			defer channel.Close()
			for request := range channelRequests {
				if request.Type != "exec" {
					_ = request.Reply(false, nil)
					continue
				}
				var payload struct{ Command string }
				_ = ssh.Unmarshal(request.Payload, &payload)
				_ = request.Reply(true, nil)
				// 클라이언트는 입력을 다 보낸 뒤 쓰기를 닫는다(입력이 없으면 바로 닫는다).
				stdin, _ := io.ReadAll(channel)
				stdout, stderr, status := f.handle(payload.Command, stdin)
				_, _ = io.WriteString(channel, stdout)
				_, _ = io.WriteString(channel.Stderr(), stderr)
				_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
				return
			}
		}()
	}
}

func TestCaptureAsRootWithoutPasswordNeverSendsOne(t *testing.T) {
	fake := &fakeSudo{stdout: "uid=0\n"}
	client := startFakeSudo(t, fake)
	asked := false
	memory := login("s3cret")
	stdout, _, err := CaptureAsRoot(context.Background(), client, "id",
		func(ctx context.Context) (string, *SudoAttempt) { asked = true; return memory.Take(ctx) },
		1024, 256)
	if err != nil {
		t.Fatalf("CaptureAsRoot() error = %v", err)
	}
	if got := string(stdout.Head); got != "uid=0\n" || stdout.Total != int64(len(got)) {
		t.Fatalf("stdout = %q (total %d), want the command output without the marker", got, stdout.Total)
	}
	calls := fake.calls()
	if asked || len(calls) != 1 || calls[0].stdin != "" {
		t.Fatalf("asked=%v calls=%+v: a host that allows sudo without a password must never get one", asked, calls)
	}
}

func TestCaptureAsRootSendsTheLoginPasswordOnlyThroughInput(t *testing.T) {
	fake := &fakeSudo{password: "s3cret", stdout: "done\n", status: 3}
	client := startFakeSudo(t, fake)
	memory := login("s3cret\nnot sent")
	stdout, _, err := CaptureAsRoot(context.Background(), client, "systemctl restart app",
		memory.Take, 1024, 256)
	var exitError *ssh.ExitError
	if !errors.As(err, &exitError) || exitError.ExitStatus() != 3 {
		t.Fatalf("CaptureAsRoot() error = %v, want the command's exit status 3", err)
	}
	if got := string(stdout.Head); got != "done\n" {
		t.Fatalf("stdout = %q", got)
	}
	calls := fake.calls()
	if len(calls) != 2 || calls[0].stdin != "" || calls[1].stdin != "s3cret\n" {
		t.Fatalf("calls = %+v, want sudo -n first and then the first line of the password on stdin", calls)
	}
	for _, call := range calls {
		if strings.Contains(call.command, "s3cret") {
			t.Fatalf("the password is in the command line: %q", call.command)
		}
	}
	// 받아들여진 비밀번호는 기억에 남는다.
	if password, attempt := memory.Take(context.Background()); attempt == nil || !strings.HasPrefix(password, "s3cret") {
		t.Fatalf("Take() after acceptance = %q, %v", password, attempt)
	}
}

func TestCaptureAsRootWithoutAPasswordReportsWhatSudoSaid(t *testing.T) {
	fake := &fakeSudo{password: "s3cret"}
	client := startFakeSudo(t, fake)
	_, stderr, err := CaptureAsRoot(context.Background(), client, "id",
		(&SudoMemory{}).Take, 1024, 256)
	if !errors.Is(err, ErrSudoPasswordUnavailable) {
		t.Fatalf("CaptureAsRoot() error = %v, want ErrSudoPasswordUnavailable", err)
	}
	if !strings.Contains(string(stderr.Head), "a password is required") || len(fake.calls()) != 1 {
		t.Fatalf("stderr = %q calls = %d", stderr.Head, len(fake.calls()))
	}
}

func TestCaptureAsRootNeverReplaysARejectedPassword(t *testing.T) {
	fake := &fakeSudo{password: "right"}
	client := startFakeSudo(t, fake)
	memory := login("wrong")
	_, stderr, err := CaptureAsRoot(context.Background(), client, "id", memory.Take, 1024, 256)
	if !errors.Is(err, ErrSudoRefused) {
		t.Fatalf("CaptureAsRoot() error = %v, want ErrSudoRefused", err)
	}
	if len(fake.calls()) != 2 || !strings.Contains(string(stderr.Head), "incorrect password") {
		t.Fatalf("calls=%d stderr=%q: one wrong try", len(fake.calls()), stderr.Head)
	}
	// 그 뒤로는 내밀지 않는다.
	_, _, err = CaptureAsRoot(context.Background(), client, "id", memory.Take, 1024, 256)
	if !errors.Is(err, ErrSudoPasswordUnavailable) || fake.passwordCalls() != 1 {
		t.Fatalf("second try: err=%v password calls=%d, want no replay", err, fake.passwordCalls())
	}
}

// 표식이 오기 전에 시간이 다 되면 명령이 돌았는지 알 수 없다 — 비밀번호로 다시 시도하지 않는다.
func TestCaptureAsRootDoesNotRetryWhenTheFirstTryTimesOut(t *testing.T) {
	fake := &fakeSudo{password: "s3cret", stall: 2 * time.Second}
	client := startFakeSudo(t, fake)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	asked := false
	memory := login("s3cret")
	_, _, err := CaptureAsRoot(ctx, client, "reboot",
		func(ctx context.Context) (string, *SudoAttempt) { asked = true; return memory.Take(ctx) }, 1024, 256)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CaptureAsRoot() error = %v, want the deadline", err)
	}
	tries := 0
	for _, call := range fake.calls() {
		if strings.Contains(call.command, "reboot") {
			tries++
		}
	}
	if asked || tries != 1 {
		t.Fatalf("asked=%v tries=%d", asked, tries)
	}
}

func TestCaptureAsRootStripsTheMarkerFromLongOutput(t *testing.T) {
	fake := &fakeSudo{before: "motd\n", stdout: strings.Repeat("x", 100) + "END"}
	client := startFakeSudo(t, fake)
	stdout, _, err := CaptureAsRoot(context.Background(), client, "cat big", nil, 128, 8)
	if err != nil {
		t.Fatalf("CaptureAsRoot() error = %v", err)
	}
	// 앞부분 128 바이트 = "motd\n" + 바깥 표식 45 바이트 + 표식 44 바이트 + x 34 개. 표식을 걷어내도 길이는 실제 출력만큼이다.
	if got := string(stdout.Head); got != "motd\n"+strings.Repeat("x", 34) {
		t.Fatalf("head = %q", got)
	}
	if stdout.Total != int64(len("motd\n")+100+len("END")) || string(stdout.Tail) != "xxxxxEND" || !stdout.Truncated() {
		t.Fatalf("total=%d tail=%q truncated=%v", stdout.Total, stdout.Tail, stdout.Truncated())
	}
}

// 진짜 sudo 대신 env 를 넣어, 원격에서 돌 스크립트의 인용이 명령을 그대로 넘기는지 이 컴퓨터의 셸로 확인한다.
func TestRootScriptRunsTheCommandAfterTheMarker(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	ran := "__DOLGATE_SUDO_RUN_000000000000000000000000__"
	marker := "__DOLGATE_SUDO_OK_000000000000000000000000__"
	for _, tc := range []struct {
		command string
		stdout  string
		status  int
	}{
		{command: `printf '%s\n' "it's $((1 + 2))"`, stdout: "it's 3\n"},
		{command: "echo one; echo two >&2\nexit 4", stdout: "one\n", status: 4},
	} {
		cmd := exec.Command("sh", "-c", rootScript("env", ran, marker, tc.command))
		output, err := cmd.Output()
		status := 0
		var exitError *exec.ExitError
		if errors.As(err, &exitError) {
			status = exitError.ExitCode()
		} else if err != nil {
			t.Fatalf("%q: %v", tc.command, err)
		}
		text := string(output)
		// 로그인 설정이 무언가 찍을 수 있다 — 바깥 표식, 표식이 차례로 있고, 명령의 출력이 그 뒤에 온다.
		at := strings.Index(text, marker)
		if before := strings.Index(text, ran); before < 0 || before > at {
			t.Fatalf("%q: output %q, want the outer marker before the marker", tc.command, text)
		}
		if at < 0 || !strings.HasSuffix(text[at+len(marker):], tc.stdout) || status != tc.status {
			t.Fatalf("%q: output %q status %d, want the marker, then %q, status %d", tc.command, text, status, tc.stdout, tc.status)
		}
	}
}

// 로그인 설정이 다른 셸로 갈아타면(.profile 의 exec zsh) 우리 스크립트는 돌지 않는다. 그때 비밀번호를 보내면 그 셸이
// 비밀번호를 명령으로 읽고, 그 말("command not found: <비밀번호>")이 에이전트에게 간다 — 보내지 않는다.
func TestCaptureAsRootNeverSendsThePasswordWhenTheLoginShellDidNotRunIt(t *testing.T) {
	fake := &fakeSudo{password: "s3cret", hijacked: true}
	client := startFakeSudo(t, fake)
	asked := false
	memory := login("s3cret")
	_, stderr, err := CaptureAsRoot(context.Background(), client, "id",
		func(ctx context.Context) (string, *SudoAttempt) { asked = true; return memory.Take(ctx) }, 1024, 256)
	if !errors.Is(err, ErrSudoNotStarted) {
		t.Fatalf("CaptureAsRoot() error = %v, want ErrSudoNotStarted", err)
	}
	calls := fake.calls()
	if asked || len(calls) != 1 || calls[0].stdin != "" || strings.Contains(string(stderr.Head), "s3cret") {
		t.Fatalf("asked=%v calls=%+v stderr=%q: the password must not be sent", asked, calls, stderr.Head)
	}
}

// sudo 가 없거나 다른 까닭으로 sudo -n 이 끝났으면(1 이 아니다) 비밀번호를 넣지 않고 그 결과를 그대로 돌려준다.
func TestCaptureAsRootReturnsWhatHappenedWhenSudoIsMissing(t *testing.T) {
	fake := &fakeSudo{password: "s3cret", noSudo: true}
	client := startFakeSudo(t, fake)
	asked := false
	memory := login("s3cret")
	_, stderr, err := CaptureAsRoot(context.Background(), client, "id",
		func(ctx context.Context) (string, *SudoAttempt) { asked = true; return memory.Take(ctx) }, 1024, 256)
	var exitError *ssh.ExitError
	if !errors.As(err, &exitError) || exitError.ExitStatus() != 127 {
		t.Fatalf("CaptureAsRoot() error = %v, want exit status 127", err)
	}
	if asked || len(fake.calls()) != 1 || !strings.Contains(string(stderr.Head), "sudo: not found") {
		t.Fatalf("asked=%v calls=%d stderr=%q", asked, len(fake.calls()), stderr.Head)
	}
}

// 여러 명령이 한꺼번에 sudo 를 써도 맞는지 모르는 비밀번호는 한 번만 내민다 — 틀렸으면 나머지는 내밀지 않는다
// (한꺼번에 틀리면 pam_faillock 이 계정을 잠근다). 맞았으면 나머지도 같이 쓴다.
func TestCaptureAsRootTriesAnUnverifiedPasswordOnceAcrossCommands(t *testing.T) {
	for _, tc := range []struct {
		name     string
		login    string
		calls    int
		refused  int
		accepted int
	}{
		{name: "wrong", login: "wrong", calls: 1, refused: 1},
		{name: "right", login: "s3cret", calls: 3, accepted: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSudo{password: "s3cret", stdout: "ok\n", stallPassword: 150 * time.Millisecond}
			client := startFakeSudo(t, fake)
			memory := login(tc.login)
			var wg sync.WaitGroup
			errs := make([]error, 3)
			for i := range errs {
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					_, _, errs[i] = CaptureAsRoot(context.Background(), client, "id", memory.Take, 1024, 256)
				}(i)
			}
			wg.Wait()
			refused, accepted := 0, 0
			for _, err := range errs {
				switch {
				case errors.Is(err, ErrSudoRefused):
					refused++
				case err == nil:
					accepted++
				case !errors.Is(err, ErrSudoPasswordUnavailable):
					t.Fatalf("unexpected error %v", err)
				}
			}
			if fake.passwordCalls() != tc.calls || refused != tc.refused || accepted != tc.accepted {
				t.Fatalf("password calls=%d refused=%d accepted=%d, want %d/%d/%d", fake.passwordCalls(), refused, accepted, tc.calls, tc.refused, tc.accepted)
			}
		})
	}
}

// 늦게 온 '틀림' 은 그때 내민 비밀번호에만 적용한다 — 그사이 사람이 넣어 받아들여진 비밀번호를 지우지 않는다.
func TestSudoMemoryLateRefusalKeepsTheTypedPassword(t *testing.T) {
	memory := login("old")
	_, first := memory.Take(context.Background())
	memory.Typed("new").Done(SudoAccepted)
	first.Done(SudoRefused)
	password, attempt := memory.Take(context.Background())
	if password != "new" || attempt == nil {
		t.Fatalf("Take() = %q, %v, want the typed password", password, attempt)
	}
	// 사람이 친 비밀번호가 틀려도 기억한 것은 그대로다.
	memory.Typed("typo").Done(SudoRefused)
	if password, _ := memory.Take(context.Background()); password != "new" {
		t.Fatalf("Take() after a wrong typed password = %q", password)
	}
}

// 결과를 기다리던 명령은 시도가 끝나면 이어서 간다. 기다리는 쪽의 ctx 가 끝나면 내밀지 않고 그만둔다.
func TestSudoMemoryWaitersFollowTheFirstAttempt(t *testing.T) {
	memory := login("s3cret")
	_, first := memory.Take(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if password, attempt := memory.Take(ctx); password != "" || attempt != nil {
		t.Fatalf("Take() while another attempt is unverified = %q, want to wait and give up", password)
	}
	done := make(chan string, 1)
	go func() {
		password, _ := memory.Take(context.Background())
		done <- password
	}()
	first.Done(SudoAccepted)
	select {
	case password := <-done:
		if password != "s3cret" {
			t.Fatalf("waiter got %q", password)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter did not continue after the first attempt")
	}
}

func TestScrubSecretHidesTheReplayedPassword(t *testing.T) {
	output := scrubSecret(CapturedOutput{Head: []byte("x s3cret y"), Tail: []byte("s3cret")}, "s3cret")
	if string(output.Head) != "x *** y" || string(output.Tail) != "***" {
		t.Fatalf("scrubbed = %q / %q", output.Head, output.Tail)
	}
	if got := scrubSecret(CapturedOutput{Head: []byte("abc")}, "ab"); string(got.Head) != "abc" {
		t.Fatalf("short secrets are left alone, got %q", got.Head)
	}
}
