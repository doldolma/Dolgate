//go:build !windows

package localsession

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/protocol"
)

// 로컬 셸은 우리가 직접 띄우므로 통합을 **기동 파일**로 넣는다. 타이핑이 없어지면 그에 딸린
// 문제가 통째로 사라진다 — tty 한 줄 상한, 화면에서 echo 걷어내기, 프롬프트 기다리기.
//
// 확인할 것은 셋이다: (1) 사용자 rc 가 그대로 살아 있는가, (2) 화면에 아무것도 타이핑되지
// 않는가, (3) **첫 프롬프트부터** 마커가 붙는가(타이핑 방식은 첫 프롬프트에 마커가 없었다).
func TestLocalShellIntegrationComesFromStartupFiles(t *testing.T) {
	for _, tc := range []struct {
		shell  string
		rcName string
		rcBody string
	}{
		{shell: "bash", rcName: ".bashrc", rcBody: "export DOLGATE_RC_RAN=yes\nPS1='ready$ '\n"},
		{shell: "zsh", rcName: ".zshrc", rcBody: "export DOLGATE_RC_RAN=yes\nPS1='ready$ '\n"},
	} {
		t.Run(tc.shell, func(t *testing.T) {
			shellPath, err := exec.LookPath(tc.shell)
			if err != nil {
				t.Skipf("%s 가 없다", tc.shell)
			}
			// 사용자 홈을 흉내낸다 — 실제 홈의 설정을 건드리지 않는다.
			home := newShellHome(t)
			if err := os.WriteFile(filepath.Join(home, tc.rcName), []byte(tc.rcBody), 0o600); err != nil {
				t.Fatal(err)
			}

			captured := &unixCapturedOutput{}
			manager := NewManager(
				func(protocol.Event) {},
				func(_ protocol.StreamFrame, data []byte) { captured.append(data) },
			)
			if err := manager.Connect("s1", "r1", protocol.LocalConnectPayload{
				Cols: 120, Rows: 32,
				Executable: shellPath,
				ShellKind:  tc.shell,
				Env:        map[string]string{"HOME": home, "ZDOTDIR": ""},
			}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = manager.Disconnect("s1") })
			// 렌더러가 하는 그대로 부른다 — 기동 파일로 이미 넣었으면 아무것도 쓰지 않아야 한다.
			if err := manager.InstallShellIntegration("s1"); err != nil {
				t.Fatal(err)
			}

			// 마커와 프롬프트가 **둘 다** 올 때까지 기다린다 — 하나만 보고 자리를 비교하면
			// 아직 안 온 쪽이 -1 이라 엉뚱하게 판정한다.
			if !waitFor(t, 8*time.Second, func() bool {
				output := captured.snapshot()
				return strings.Contains(output, "\x1b]133;A") && strings.Contains(output, "ready$")
			}) {
				t.Fatalf("첫 프롬프트에 마커가 없다:\n%q", captured.snapshot())
			}
			// 마커가 프롬프트보다 먼저 온다 = 훅이 프롬프트를 그리기 전에 이미 걸려 있었다.
			output := captured.snapshot()
			if strings.Index(output, "\x1b]133;A") > strings.Index(output, "ready$") {
				t.Fatalf("첫 프롬프트에는 마커가 없었다(뒤늦게 붙었다):\n%q", output)
			}
			if strings.Contains(output, "__ds_o") {
				t.Fatalf("타이핑한 흔적이 화면에 있다:\n%q", output)
			}

			// 사용자 rc 가 살아 있는지 — 그 값이 셸 안에 있어야 한다.
			if err := manager.WriteBytes("s1", []byte("echo rc=$DOLGATE_RC_RAN\r")); err != nil {
				t.Fatal(err)
			}
			if !waitFor(t, 5*time.Second, func() bool {
				return strings.Contains(captured.snapshot(), "rc=yes")
			}) {
				t.Fatalf("사용자 rc 가 실행되지 않았다:\n%q", captured.snapshot())
			}
		})
	}
}

// zsh 는 시작 파일마다 ZDOTDIR 를 다시 본다. 사용자의 .zshenv 가 ZDOTDIR 를 옮기는 구성
// (`~/.config/zsh` 등)에서 우리 심이 그것을 되돌리지 않으면, 다음 파일부터 그 디렉터리에서
// 읽혀 우리 .zshrc 가 실행되지 않는다 — 통합이 조용히 꺼진다.
func TestZshStartupIntegrationSurvivesUserZdotdir(t *testing.T) {
	shellPath, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh 가 없다")
	}
	home := newShellHome(t)
	userZdotdir := filepath.Join(home, "config", "zsh")
	if err := os.MkdirAll(userZdotdir, 0o700); err != nil {
		t.Fatal(err)
	}
	// 사용자 .zshenv 가 ZDOTDIR 를 옮긴다.
	if err := os.WriteFile(
		filepath.Join(home, ".zshenv"),
		[]byte("export ZDOTDIR=\""+userZdotdir+"\"\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	// 사용자 rc 는 옮긴 디렉터리에 있다 — 그것도 살아 있어야 한다.
	if err := os.WriteFile(
		filepath.Join(userZdotdir, ".zshrc"),
		[]byte("export DOLGATE_RC_RAN=yes\nPS1='ready$ '\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}

	captured := &unixCapturedOutput{}
	manager := NewManager(
		func(protocol.Event) {},
		func(_ protocol.StreamFrame, data []byte) { captured.append(data) },
	)
	if err := manager.Connect("s1", "r1", protocol.LocalConnectPayload{
		Cols: 120, Rows: 32,
		Executable: shellPath,
		ShellKind:  "zsh",
		Env:        map[string]string{"HOME": home, "ZDOTDIR": ""},
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Disconnect("s1") })
	if err := manager.InstallShellIntegration("s1"); err != nil {
		t.Fatal(err)
	}

	if !waitFor(t, 8*time.Second, func() bool {
		output := captured.snapshot()
		return strings.Contains(output, "\x1b]133;A") && strings.Contains(output, "ready$")
	}) {
		t.Fatalf("옮긴 ZDOTDIR 에서 통합이 실행되지 않았다:\n%q", captured.snapshot())
	}
	if err := manager.WriteBytes("s1", []byte("echo rc=$DOLGATE_RC_RAN\r")); err != nil {
		t.Fatal(err)
	}
	if !waitFor(t, 5*time.Second, func() bool {
		return strings.Contains(captured.snapshot(), "rc=yes")
	}) {
		t.Fatalf("옮긴 디렉터리의 사용자 rc 가 실행되지 않았다:\n%q", captured.snapshot())
	}
}

// 로컬 셸은 그 컴퓨터의 보통 터미널과 똑같이 시작해야 한다 — 같은 설정 파일을 같은 차례로 읽고, 명령 기록도 같은 곳에 둔다.
// 맥에서는 명령 기록이 임시 폴더에 쌓여 ↑ 를 눌러도 쓰던 명령이 없었고, 로그인 셸이 아니라서 ~/.zprofile 에 적은 PATH 가 빠졌다.
func TestLocalShellStartsAsInAPlainTerminal(t *testing.T) {
	// 읽힌 파일이 제 이름을 적는다.
	ran := func(name string) string { return "RAN=\"$RAN " + name + "\"\n" }
	zsh := func(dir string) map[string]string {
		return map[string]string{
			filepath.Join(dir, ".zprofile"): ran("zprofile") + "export PATH=\"$PATH:/from/zprofile\"\n",
			filepath.Join(dir, ".zshrc"):    ran("zshrc"),
			filepath.Join(dir, ".zlogin"):   ran("zlogin"),
		}
	}
	movedByZshenv := zsh("zsh")
	movedByZshenv[".zshenv"] = ran("zshenv") + "export ZDOTDIR=\"$HOME/zsh\"\n"

	for _, tc := range []struct {
		name    string
		shell   string
		files   map[string]string // 홈에서의 자리와 내용
		zdotdir string            // 밖에서 정한 ZDOTDIR
	}{
		{name: "zsh", shell: "zsh", files: zsh("")},
		{name: "zsh with ZDOTDIR", shell: "zsh", files: zsh("zsh"), zdotdir: "zsh"},
		{name: "zsh with ZDOTDIR from zshenv", shell: "zsh", files: movedByZshenv},
		{name: "bash", shell: "bash", files: map[string]string{
			".bash_profile": ran("bash_profile") + "export PATH=\"$PATH:/from/profile\"\n",
			".profile":      ran("profile"),
			".bashrc":       ran("bashrc"),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			shellPath := useShellAndHome(t, tc.shell, tc.files)
			if tc.zdotdir != "" {
				t.Setenv("ZDOTDIR", filepath.Join(os.Getenv("HOME"), tc.zdotdir))
			}

			// 맥의 터미널은 로그인 셸로, 리눅스의 터미널은 그냥 띄운다.
			const report = `echo "<$RAN|$HISTFILE|$PATH>"`
			plain := exec.Command(shellPath, "-ic", report)
			if runtime.GOOS == "darwin" {
				plain.Args[0] = "-" + tc.shell
			}
			output, err := plain.Output()
			if err != nil {
				t.Fatal(err)
			}
			want := strings.TrimSpace(string(output))
			if !strings.HasPrefix(want, "< ") {
				t.Fatalf("보통 %s 가 설정을 읽지 못했다: %q", tc.shell, want)
			}
			if got := reportFromLocalShell(t, report, want); !strings.Contains(got, want) {
				t.Fatalf("보통 %s 와 다르다.\n바란 것 %s\n%q", tc.shell, want, got)
			}
		})
	}
}

// Kiro·Amazon Q 는 사용자의 설정 맨 위에서 셸을 제 가상 터미널로 바꾸고(exec) 그 안에서 셸을 다시 띄운다. 그 셸도 우리 심을 읽어야
// 통합이 살아 있다. 그러지 않으면 자동완성·명령 블록·AI 컨텍스트가 조용히 꺼진다.
func TestZshIntegrationSurvivesSettingsThatReplaceTheShell(t *testing.T) {
	const replace = `if [ -z "$REPLACED" ]; then REPLACED=yes exec zsh; fi` + "\n"
	files := []string{".zshrc"}
	if runtime.GOOS == "darwin" {
		files = append(files, ".zprofile")
	}
	for _, name := range files {
		t.Run(strings.TrimPrefix(name, "."), func(t *testing.T) {
			useShellAndHome(t, "zsh", map[string]string{name: replace + "RAN=yes\n"})
			const want = "<yes>"
			if got := reportFromLocalShell(t, `echo "<$REPLACED>"`, want); !strings.Contains(got, want) {
				t.Fatalf("다시 뜬 셸이 아니다:\n%q", got)
			}
		})
	}
}

// newShellHome 은 셸에 줄 새 홈이다. t.TempDir 은 쓰지 않는다 — 셸이 나가면서 여기에 명령 기록을 쓰는데, 지우는 사이에 그것이 생기면
// 시험이 실패한다.
func newShellHome(t *testing.T) string {
	t.Helper()
	home, err := os.MkdirTemp("", "dolgate-shell-home-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		waitFor(t, 2*time.Second, func() bool { return os.RemoveAll(home) == nil })
	})
	return home
}

// useShellAndHome 은 로컬 셸이 이 셸과 새 홈으로 뜨게 하고 셸의 경로를 돌려준다. 실제 홈의 설정과 기록은 건드리지 않는다.
func useShellAndHome(t *testing.T, shell string, files map[string]string) string {
	t.Helper()
	shellPath, err := exec.LookPath(shell)
	if err != nil {
		t.Skipf("%s 가 없다", shell)
	}
	home := newShellHome(t)
	for name, body := range files {
		path := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("SHELL", shellPath)
	t.Setenv("ZDOTDIR", "")
	os.Unsetenv("ZDOTDIR")
	return shellPath
}

// reportFromLocalShell 은 로컬 셸을 열어 통합이 걸린 프롬프트를 기다린 뒤 명령을 치고, want 가 나올 때까지의 출력을 돌려준다.
func reportFromLocalShell(t *testing.T, command string, want string) string {
	t.Helper()
	captured := &unixCapturedOutput{}
	manager := NewManager(
		func(protocol.Event) {},
		func(_ protocol.StreamFrame, data []byte) { captured.append(data) },
	)
	if err := manager.Connect("s1", "r1", protocol.LocalConnectPayload{Cols: 120, Rows: 32}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Disconnect("s1") })
	if !waitFor(t, 8*time.Second, func() bool {
		return strings.Contains(captured.snapshot(), "\x1b]133;A")
	}) {
		t.Fatalf("셸 통합이 실행되지 않았다:\n%q", captured.snapshot())
	}
	if err := manager.WriteBytes("s1", []byte(command+"\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 5*time.Second, func() bool {
		return strings.Contains(captured.snapshot(), want)
	})
	return captured.snapshot()
}
