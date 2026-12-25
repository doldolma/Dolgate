//go:build !windows

package sshcmd

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// ownGroup 이 있으면 시험 프로그램이 그 시간만큼 자는 sleep 이 된다 — timeout 처럼 프로세스 묶음을 따로 만든다.
const ownGroup = "DOLGATE_TEST_OWN_GROUP"

func TestMain(m *testing.M) {
	if seconds := os.Getenv(ownGroup); seconds != "" {
		_ = syscall.Setpgid(0, 0)
		fmt.Fprintln(os.Stderr, syscall.Exec("/bin/sleep", []string{"sleep", seconds}, os.Environ()))
		os.Exit(1)
	}
	os.Exit(m.Run())
}

// shellServer 는 받은 명령을 이 컴퓨터의 셸로 돌리는 SSH 서버다. 채널이 닫혀도 명령을 끝내지 않는다(OpenSSH 와 같다).
type shellServer struct {
	// signals 가 참이면 멈춤 신호를 명령의 프로세스 묶음에 보낸다(OpenSSH). 거짓이면 무시한다(Tailscale SSH).
	signals bool
	// path 가 있으면 명령의 PATH 다.
	path string
	// sudo 가 있으면 명령 속의 sudo 를 이 프로그램으로 바꿔 돌린다. 로그인 셸이 PATH 를 다시 정하므로 PATH 로는 이 컴퓨터의
	// 진짜 sudo 를 막지 못한다.
	sudo string
}

func (server shellServer) dial(t *testing.T) *ssh.Client {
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
			go server.serve(raw, config)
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

func (server shellServer) serve(raw net.Conn, config *ssh.ServerConfig) {
	conn, channels, requests, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	defer conn.Close()
	go ssh.DiscardRequests(requests)
	for newChannel := range channels {
		channel, requests, err := newChannel.Accept()
		if err != nil {
			continue
		}
		go server.session(channel, requests)
	}
}

func (server shellServer) session(channel ssh.Channel, requests <-chan *ssh.Request) {
	defer channel.Close()
	var command *exec.Cmd
	for request := range requests {
		switch {
		case request.Type == "exec" && command == nil:
			var payload struct{ Command string }
			_ = ssh.Unmarshal(request.Payload, &payload)
			if strings.Contains(payload.Command, "sudo -") {
				if server.sudo == "" {
					_ = request.Reply(false, nil)
					return
				}
				payload.Command = strings.ReplaceAll(payload.Command, "sudo -", server.sudo+" -")
			}
			command = exec.Command("/bin/sh", "-c", payload.Command)
			command.Env = os.Environ()
			if server.path != "" {
				command.Env = append(command.Env, "PATH="+server.path)
			}
			command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			command.Stdout, command.Stderr = channel, channel.Stderr()
			stdin, _ := command.StdinPipe()
			started := command.Start()
			_ = request.Reply(started == nil, nil)
			if started != nil {
				return
			}
			go func() {
				_, _ = io.Copy(stdin, channel)
				_ = stdin.Close()
			}()
			go func(command *exec.Cmd) {
				_ = command.Wait()
				if status := command.ProcessState.Sys().(syscall.WaitStatus); status.Signaled() {
					_, _ = channel.SendRequest("exit-signal", false, ssh.Marshal(struct {
						Signal     string
						CoreDumped bool
						Error      string
						Lang       string
					}{Signal: "TERM"}))
					_ = channel.Close()
					return
				}
				exitWith(channel, uint32(command.ProcessState.ExitCode()))
			}(command)
		case request.Type == "signal" && server.signals && command != nil:
			_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
		case request.WantReply:
			_ = request.Reply(false, nil)
		}
	}
}

// sleepFor 는 이 시험만 쓰는 길이의 sleep 이다 — 남았는지 프로세스 목록에서 그 길이로 찾는다.
func sleepFor(t *testing.T) string {
	t.Helper()
	random := make([]byte, 3)
	_, _ = rand.Read(random)
	seconds := fmt.Sprintf("61.%d%d%d", random[0], random[1], random[2])
	t.Cleanup(func() {
		for _, pid := range sleeping(t, seconds) {
			_ = exec.Command("kill", "-9", pid).Run()
		}
	})
	return seconds
}

func sleeping(t *testing.T, seconds string) []string {
	t.Helper()
	out, err := exec.Command("ps", "-A", "-ww", "-o", "pid=", "-o", "stat=", "-o", "args=").Output()
	if err != nil {
		t.Fatal(err)
	}
	var pids []string
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 4 && fields[2] == "sleep" && fields[3] == seconds && !strings.HasPrefix(fields[1], "Z") {
			pids = append(pids, fields[0])
		}
	}
	return pids
}

// cancelWhenRunning 은 command 를 돌리다가 그 안의 sleep 이 뜨면 취소하고, 멈춘 것을 확인했는지 돌려준다.
func cancelWhenRunning(t *testing.T, seconds string, run func(ctx context.Context) error) bool {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- run(ctx) }()
	waitUntil(t, "원격 명령", func() bool { return len(sleeping(t, seconds)) > 0 })
	cancel()
	select {
	case err := <-finished:
		var stopped *StoppedError
		if !errors.As(err, &stopped) || !errors.Is(err, context.Canceled) {
			t.Fatalf("err %#v", err)
		}
		return stopped.Stopped
	case <-time.After(stopLimit + cancelGrace + 3*time.Second):
		t.Fatal("취소가 끝나지 않는다")
		return false
	}
}

// 취소한 명령은 서버가 멈춤 신호를 무시해도(Tailscale SSH) 원격에 남지 않는다. 신호를 받는 서버(OpenSSH)에서도 프로세스
// 묶음을 따로 만드는 명령(timeout 등)까지 멈춘다.
func TestCancelledCommandsDoNotKeepRunning(t *testing.T) {
	for _, signals := range []bool{false, true} {
		for name, command := range map[string]string{
			"단순한 명령":    "exec sleep %s",
			"여러 문장":     "echo start; sleep %s; echo end",
			"파이프":       "sleep %s | cat",
			"묶음을 따로 만듦": ownGroup + "=%s " + QuotePosix(os.Args[0]),
		} {
			t.Run(fmt.Sprintf("%s/신호 받음=%v", name, signals), func(t *testing.T) {
				t.Parallel()
				client, seconds := shellServer{signals: signals}.dial(t), sleepFor(t)
				stopped := cancelWhenRunning(t, seconds, func(ctx context.Context) error {
					_, _, err := Capture(ctx, client, "sh -lc "+QuotePosix(fmt.Sprintf(command, seconds)), 1024, 1024)
					return err
				})
				if left := sleeping(t, seconds); !stopped || len(left) > 0 {
					t.Fatalf("멈춘 것 확인=%v, 남은 것 %v", stopped, left)
				}
			})
		}
	}
}

// 멈추라는 신호를 무시하는 명령은 남는다. 그때는 멈췄다고 하지 않는다.
func TestACommandThatIgnoresTheSignalIsNotReportedAsStopped(t *testing.T) {
	client, seconds := shellServer{signals: true}.dial(t), sleepFor(t)
	stopped := cancelWhenRunning(t, seconds, func(ctx context.Context) error {
		_, _, err := Capture(ctx, client, "trap '' TERM; sleep "+seconds, 1024, 1024)
		return err
	})
	if left := sleeping(t, seconds); stopped || len(left) == 0 {
		t.Fatalf("멈춘 것 확인=%v, 남은 것 %v", stopped, left)
	}
}

// tools 는 names 만 있는 폴더다(PATH 로 쓴다).
func tools(t *testing.T, names ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, name := range names {
		path, err := exec.LookPath(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// 프로세스 목록을 볼 수 없는 서버(ps 없음)에서는 SSH 신호로 멈춘다.
func TestCancelFallsBackToTheSignalWithoutPs(t *testing.T) {
	client, seconds := shellServer{signals: true, path: tools(t, "sh", "sleep")}.dial(t), sleepFor(t)
	stopped := cancelWhenRunning(t, seconds, func(ctx context.Context) error {
		_, _, err := Capture(ctx, client, "sleep "+seconds, 1024, 1024)
		return err
	})
	if left := sleeping(t, seconds); !stopped || len(left) > 0 {
		t.Fatalf("멈춘 것 확인=%v, 남은 것 %v", stopped, left)
	}
}

// fakeSudoProgram 은 부른 것을 적고 받은 명령을 그대로 돌리는 sudo 다. refuse 는 돌리지 않을 때를 정하는 셸 조건이다($how 는
// 첫 인자, $calls 는 지금까지 부른 수).
func fakeSudoProgram(t *testing.T, refuse string) (program string, calls func() string) {
	t.Helper()
	dir := t.TempDir()
	program, log := filepath.Join(dir, "fake-sudo"), filepath.Join(dir, "calls")
	script := "#!/bin/sh\nhow=$1\nwhile [ \"$1\" != -- ]; do shift; done\nshift\n" +
		"typed=; [ \"$how\" = -S ] && read -r typed\nprintf '%s\\n' \"$how$typed\" >> " + QuotePosix(log) + "\n" +
		"calls=$(grep -c . " + QuotePosix(log) + ")\nif " + refuse + "; then exit 1; fi\nexec \"$@\"\n"
	if err := os.WriteFile(program, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return program, func() string {
		data, _ := os.ReadFile(log)
		return strings.Join(strings.Fields(string(data)), " ")
	}
}

// root 로 도는 명령은 root 로 멈춘다 — 비밀번호를 넣어 띄웠으면 멈출 때도 그것을 넣는다.
func TestCancelledRootCommandsAreStoppedAsRoot(t *testing.T) {
	for name, tc := range map[string]struct {
		refuse string
		want   string
	}{
		"비밀번호 없이": {refuse: "false", want: "-n -n"},
		"비밀번호로":   {refuse: `[ "$how" = -n ]`, want: "-n -Ss3cret -Ss3cret"},
	} {
		t.Run(name, func(t *testing.T) {
			sudo, calls := fakeSudoProgram(t, tc.refuse)
			client, seconds := shellServer{sudo: sudo}.dial(t), sleepFor(t)
			stopped := cancelWhenRunning(t, seconds, func(ctx context.Context) error {
				_, _, err := CaptureAsRoot(ctx, client, "sleep "+seconds, login("s3cret").Take, 1024, 1024)
				return err
			})
			if left := sleeping(t, seconds); !stopped || len(left) > 0 || calls() != tc.want {
				t.Fatalf("멈춘 것 확인=%v, 남은 것 %v, 부른 sudo %q", stopped, left, calls())
			}
		})
	}
}

// root 로 도는 명령을 직접 찾아 멈추지 못했으면, 바깥 셸이 신호로 끝났어도 멈췄다고 하지 않는다.
func TestARootCommandThatCouldNotBeFoundIsNotReportedAsStopped(t *testing.T) {
	sudo, _ := fakeSudoProgram(t, `[ "$calls" -gt 1 ]`)
	client, seconds := shellServer{signals: true, sudo: sudo}.dial(t), sleepFor(t)
	if cancelWhenRunning(t, seconds, func(ctx context.Context) error {
		_, _, err := CaptureAsRoot(ctx, client, "sleep "+seconds, nil, 1024, 1024)
		return err
	}) {
		t.Fatal("확인하지 못했는데 멈췄다고 했다")
	}
}

// 끝나는 순간에 취소해도 오래 기다리지 않는다. 끝난 명령은 제 결과를, 멈춘 명령은 멈췄다고 돌려준다.
func TestCancellingACommandThatIsJustEnding(t *testing.T) {
	client := shellServer{}.dial(t)
	for attempt := range 40 {
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(time.Duration(attempt)*time.Millisecond, cancel)
		started := time.Now()
		_, _, err := Capture(ctx, client, "true", 1024, 1024)
		cancel()
		var stopped *StoppedError
		if err != nil && (!errors.As(err, &stopped) || !stopped.Stopped) {
			t.Fatalf("%d번째: %#v", attempt, err)
		}
		if elapsed := time.Since(started); elapsed > 2*time.Second {
			t.Fatalf("%d번째: %s 기다렸다", attempt, elapsed)
		}
	}
}

// 나중에 찾으려고 감싸도 출력과 종료 코드는 그대로다.
func TestStoppableKeepsOutputAndExitCode(t *testing.T) {
	client := shellServer{}.dial(t)
	for _, command := range []string{
		"exit 3",
		"printf out; printf err >&2",
		"echo hi # 뒤에 붙은 설명",
		"cat <<'END'\n$HOME `date`\nEND",
		`printf '%s|' "it's" "$0" "$#"`,
		"no-such-command-here",
		"echo 'a b'; false",
	} {
		line := "sh -lc " + QuotePosix(command)
		plainOut, plainErr, plain := Run(client, line)
		out, errout, wrapped := Capture(context.Background(), client, line, 4096, 1024)
		if string(out.Head) != string(plainOut) || string(errout.Head) != string(plainErr) || exitCode(wrapped) != exitCode(plain) {
			t.Errorf("%q: %q %q %d, want %q %q %d", command, out.Head, errout.Head, exitCode(wrapped), plainOut, plainErr, exitCode(plain))
		}
	}
}

func exitCode(err error) int {
	var exitError *ssh.ExitError
	if errors.As(err, &exitError) {
		return exitError.ExitStatus()
	}
	if err != nil {
		return -1
	}
	return 0
}
