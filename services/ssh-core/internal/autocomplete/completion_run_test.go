package autocomplete

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/sshcmd"
)

// 승격은 세션 종류마다 따로 구현하면 한쪽만 되는 일이 생긴다(실제로 tmux 에서 도커를 못 읽었다).
// 여기서 한 번 검사해 두면 그 경로를 쓰는 모든 연결이 같은 규칙을 따른다.

var okMarkerPattern = regexp.MustCompile(`__DOLGATE_SUDO_OK_[0-9a-f]+__`)

// login 은 접속 비밀번호를 기억한 연결이다(빈 값이면 되물릴 것이 없다).
func login(password string) *sshcmd.SudoMemory {
	memory := &sshcmd.SudoMemory{}
	memory.SetLogin("password", password)
	return memory
}

// refusedAfter 는 그 연결이 더는 비밀번호를 내주지 않는지(거절당해 잠겼는지)다.
func refusedAfter(memory *sshcmd.SudoMemory) bool {
	password, _ := memory.Take(context.Background())
	return password == ""
}

func TestRunCompletionWithoutPasswordNeverTouchesRemote(t *testing.T) {
	calls := 0
	target := CompletionTarget{
		Run: func(string, bool) (sshcmd.CompletionOutput, error) {
			calls++
			return sshcmd.CompletionOutput{}, nil
		},
		// 키·에이전트로 붙은 연결이거나 이미 거절당한 뒤 — 되물릴 값이 없다.
		Sudo: &sshcmd.SudoMemory{},
	}

	_, err := RunCompletion(target, "docker ps -a", true, true)

	if !errors.Is(err, sshcmd.ErrSudoPasswordUnavailable) {
		t.Fatalf("되물릴 값이 없으면 그 자리에서 끝나야 한다: %v", err)
	}
	if calls != 0 {
		t.Fatalf("원격을 건드리지 않아야 한다: %d 회 실행됨", calls)
	}
}

func TestRunCompletionElevatesAndStripsMarker(t *testing.T) {
	var ran string
	target := CompletionTarget{
		Run: func(command string, _ bool) (sshcmd.CompletionOutput, error) {
			ran = command
			// sudo 가 명령을 시작하면 표식이 먼저 찍힌다.
			marker := okMarkerPattern.FindString(command)
			if marker == "" {
				t.Fatalf("표식이 스크립트에 없다: %q", command)
			}
			return sshcmd.CompletionOutput{Stdout: []byte(marker + "CONTAINER ID\n")}, nil
		},
		Sudo: login("hunter2"),
	}

	out, err := RunCompletion(target, "docker ps -a", true, true)

	if err != nil {
		t.Fatalf("승격이 통해야 한다: %v", err)
	}
	if string(out.Stdout) != "CONTAINER ID\n" {
		t.Fatalf("표식을 걷어낸 원문이어야 한다: %q", out.Stdout)
	}
	if !strings.Contains(ran, "sudo -S -p ''") {
		t.Fatalf("sudo 로 감싸야 한다: %q", ran)
	}
	if strings.Contains(ran, "hunter2 ") || strings.Contains(ran, "sudo -S -p '' hunter2") {
		t.Fatalf("비밀번호가 인자로 나가면 안 된다(ps 에 남는다): %q", ran)
	}
}

func TestRunCompletionDeniesOnceWhenSudoRefuses(t *testing.T) {
	memory := login("wrong")
	target := CompletionTarget{
		// 표식이 없다 = sudo 가 명령을 시작하지도 못했다.
		Run:  func(string, bool) (sshcmd.CompletionOutput, error) { return sshcmd.CompletionOutput{}, nil },
		Sudo: memory,
	}

	_, err := RunCompletion(target, "docker ps -a", true, true)

	if !errors.Is(err, sshcmd.ErrSudoRefused) {
		t.Fatalf("거절로 판정해야 한다: %v", err)
	}
	if !refusedAfter(memory) {
		t.Fatal("이 연결에서 다시 내밀지 않게 잠가야 한다")
	}
}

func TestRunCompletionKeepsRoundTripFailureUndecided(t *testing.T) {
	// 왕복 자체가 실패한 것은 "비밀번호가 틀렸다" 가 아니다 — 여기서 잠그면 멀쩡한 호스트가 막힌다.
	memory := login("hunter2")
	boom := errors.New("lane busy")
	target := CompletionTarget{
		Run:  func(string, bool) (sshcmd.CompletionOutput, error) { return sshcmd.CompletionOutput{}, boom },
		Sudo: memory,
	}

	_, err := RunCompletion(target, "docker ps -a", true, true)

	if !errors.Is(err, boom) {
		t.Fatalf("왕복 오류를 그대로 올려야 한다: %v", err)
	}
	if refusedAfter(memory) {
		t.Fatal("거절로 단정하면 안 된다")
	}
}

// 왕복이 중간에 끊기면 표식을 아직 걷어내지 않은 stdout 이 남는다. 호출자는 오류가 나도 찍힌
// 것이 있으면 그것을 쓰므로, 그대로 올리면 첫 줄에 표식이 붙은 채 파싱된다.
func TestRunCompletionDropsUnstrippedOutputOnRoundTripFailure(t *testing.T) {
	boom := errors.New("connection lost")
	target := CompletionTarget{
		Run: func(command string, _ bool) (sshcmd.CompletionOutput, error) {
			marker := okMarkerPattern.FindString(command)
			// sudo 가 표식을 찍고 명령도 일부 찍은 뒤 채널이 끊겼다.
			return sshcmd.CompletionOutput{Stdout: []byte(marker + "a1\tweb\t")}, boom
		},
		Sudo: login("hunter2"),
	}

	out, err := RunCompletion(target, "docker ps -a", true, true)

	if !errors.Is(err, boom) {
		t.Fatalf("왕복 오류를 그대로 올려야 한다: %v", err)
	}
	if len(out.Stdout) != 0 {
		t.Fatalf("표식이 붙은 출력을 올리면 안 된다: %q", out.Stdout)
	}
}

func TestRunCompletionFallsBackWhenWorkerChannelIsUnavailable(t *testing.T) {
	target := CompletionTarget{
		Run: func(string, bool) (sshcmd.CompletionOutput, error) {
			return sshcmd.CompletionOutput{}, sshcmd.ErrCompletionWorkerUnavailable
		},
		Fallback: func(command string, timeout time.Duration) ([]byte, error) {
			if timeout <= 0 {
				t.Fatalf("남은 예산을 넘겨야 한다: %v", timeout)
			}
			return []byte("ok\n"), nil
		},
	}

	out, err := RunCompletion(target, "ls -1Ap", false, false)

	if err != nil || string(out.Stdout) != "ok\n" {
		t.Fatalf("폴백 결과를 줘야 한다: %q %v", out.Stdout, err)
	}
}

func TestRunCompletionKeepsOutputOverError(t *testing.T) {
	// 완성 명령이 0 이 아닌 코드로 끝나도 찍은 것이 있으면 그것을 준다(best-effort).
	target := CompletionTarget{
		Run: func(string, bool) (sshcmd.CompletionOutput, error) {
			return sshcmd.CompletionOutput{Stdout: []byte("partial"), Truncated: false}, errors.New("exit status 1")
		},
	}

	out, _ := RunCompletion(target, "git branch", false, false)

	if string(out.Stdout) != "partial" {
		t.Fatalf("찍은 것을 그대로 줘야 한다: %q", out.Stdout)
	}
}
