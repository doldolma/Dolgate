package localsession

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"dolssh/services/ssh-core/internal/autocomplete"
	"dolssh/services/ssh-core/internal/flowcontrol"
	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/sshcmd"
)

// shellIntegrationHandshakeTimeout bounds how long the echo-suppression
// handshake waits for the first OSC 133;A marker after a re-injection before
// releasing buffered output (non-bash/zsh subshell).
const shellIntegrationHandshakeTimeout = 8 * time.Second

// 접속 직후 통합 주입을 미루는 창. 서브셸 재주입보다 짧다 — 로컬 PTY 출력은 즉시 오므로
// 프롬프트 뒤 조용해지는 것을 오래 볼 필요가 없고, 이 기다림은 그대로 기능(cwd·마커·자동완성)이
// 켜지는 지연이 된다.
const (
	installPromptSettleQuiet = 150 * time.Millisecond
	installPromptMaxWait     = 3 * time.Second
)

type EventEmitter func(protocol.Event)
type StreamEmitter func(protocol.StreamFrame, []byte)

type runnerFactory func(protocol.LocalConnectPayload) (sessionRunner, error)

type sessionHandle struct {
	runner  sessionRunner
	closed  chan struct{}
	streams sync.WaitGroup
	// lastRead 는 읽기 루프가 마지막으로 출력을 읽은 시각(UnixNano)이다. 프로그램이 끝난 뒤 받아 둔
	// 출력을 다 읽었는지 가늠한다(drainStreams).
	lastRead atomic.Int64
	// exited 는 프로그램이 끝났다는 뜻이다. 그 뒤의 읽기 오류(PTY 가 닫혀서 나는 EIO 등)는 세션 오류가
	// 아니다 — 끝난 뒤에 남은 출력을 마저 읽으므로 그 오류를 보게 된다.
	exited              atomic.Bool
	disconnectRequested bool
	errorNotified       bool
	handshake           autocomplete.Handshake
	// reinjectGate re-installs OSC 133/7 hooks after the user enters a subshell
	// (sudo su, docker exec, ssh from a local shell). Created in Connect; a no-op
	// until Armed by ReinjectShellIntegration.
	shellProbe                  autocomplete.ShellProbe
	shellIntegrationUnsupported atomic.Bool
	reinjectGate                *autocomplete.PromptSettleGate
	// installGate 는 접속 직후 통합 주입을 **첫 프롬프트가 뜬 뒤로** 미룬다. 재주입과 따로
	// 두는 이유는 두 가지다: 둘이 겹칠 수 있고, 기다리는 시간이 다르다(로컬 출력은 즉시 오므로
	// 조용해지는 창이 짧아도 된다).
	installGate *autocomplete.PromptSettleGate
}

type Manager struct {
	mu           sync.RWMutex
	sessions     map[string]*sessionHandle
	emit         EventEmitter
	emitStream   StreamEmitter
	createRunner runnerFactory
	// flow 는 화면이 못 따라가면 PTY 읽기를 멈추게 한다(internal/flowcontrol). 읽지 않으면 PTY 가
	// 차서 프로그램이 출력하다가 기다린다. nil 이면 늘 읽는다.
	flow *flowcontrol.Registry
}

// SetFlowControl 은 세션을 열기 전에 부른다.
func (m *Manager) SetFlowControl(flow *flowcontrol.Registry) {
	m.flow = flow
}

func NewManager(emit EventEmitter, stream StreamEmitter) *Manager {
	return NewManagerWithRunnerFactory(emit, stream, defaultRunnerFactory)
}

func NewManagerWithRunnerFactory(emit EventEmitter, stream StreamEmitter, createRunner runnerFactory) *Manager {
	if createRunner == nil {
		createRunner = defaultRunnerFactory
	}

	return &Manager{
		sessions:     make(map[string]*sessionHandle),
		emit:         emit,
		emitStream:   stream,
		createRunner: createRunner,
	}
}

func (m *Manager) Connect(sessionID, requestID string, payload protocol.LocalConnectPayload) error {
	runner, err := m.createRunner(payload)
	if err != nil {
		return err
	}

	handle := &sessionHandle{
		runner:       runner,
		closed:       make(chan struct{}),
		reinjectGate: autocomplete.NewPromptSettleGate(0, 0),
		installGate: autocomplete.NewPromptSettleGate(
			installPromptSettleQuiet,
			installPromptMaxWait,
		),
	}
	m.mu.Lock()
	m.sessions[sessionID] = handle
	m.mu.Unlock()

	// 붙든 echo 꼬리는 출력이 멎으면 내보낸다(Handshake.SetIdleFlush 주석). 다른 고루틴에서
	// 불리므로 세션이 아직 살아 있을 때만 흘린다.
	handle.handshake.SetIdleFlush(func(data []byte) {
		if !m.HasSession(sessionID) {
			return
		}
		m.emitStream(protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID}, data)
	})

	m.emit(protocol.Event{
		Type:      protocol.EventConnected,
		RequestID: requestID,
		SessionID: sessionID,
		Payload: protocol.StatusPayload{
			Status:    "connected",
			ShellKind: runner.ShellKind(),
		},
	})

	for _, reader := range runner.Streams() {
		handle.streams.Add(1)
		go m.stream(sessionID, handle, reader)
	}

	go m.waitForSession(sessionID)
	return nil
}

func (m *Manager) HasSession(sessionID string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.sessions[sessionID]
	return ok
}

func (m *Manager) WriteBytes(sessionID string, data []byte) error {
	session, err := m.getSession(sessionID)
	if err != nil {
		return err
	}
	return session.runner.Write(data)
}

func (m *Manager) CollectAutocomplete(sessionID string, revision int) (autocomplete.Result, error) {
	session, err := m.getSession(sessionID)
	if err != nil {
		return autocomplete.Result{}, err
	}
	return autocomplete.CollectLocal(session.runner.ShellKind(), revision), nil
}

// RunCompletionCommand runs a short read-only command for dynamic completion in
// a one-off subprocess (separate from the interactive PTY). The renderer
// resolves directories to absolute paths (via OSC 7 cwd), so the subprocess cwd
// is not relied upon. Bounded by CompletionTimeout and CapOutput.
//
// background(폴링인가)는 여기서 쓰지 않는다 — 로컬은 호출마다 서브프로세스를 새로 띄우므로
// 원격의 보조 채널처럼 서로 줄 서는 일이 없다. 레인을 가를 것이 애초에 없다.
//
// elevate(sudo 로 되물리기)도 쓰지 않는다 — 되물릴 비밀번호가 없다. 로컬 세션은 로그인이
// 아니라 이미 이 사용자로 떠 있는 셸이라, 앱이 들고 있는 자격증명 자체가 없다.
func (m *Manager) RunCompletionCommand(
	sessionID, command string,
	_ bool,
	_ bool,
) (sshcmd.CompletionOutput, error) {
	unknown := sshcmd.CompletionOutput{ExitCode: sshcmd.ExitCodeUnknown}
	if _, err := m.getSession(sessionID); err != nil {
		return unknown, err
	}
	// Completion commands are POSIX shell (`ls -1Ap`, `git branch`, …) run via
	// /bin/sh. A local Windows shell isn't POSIX, so dynamic completion isn't
	// supported there — degrade to nothing instead of failing on a missing
	// /bin/sh. (Remote SSH sessions still complete on the remote Unix host.)
	if runtime.GOOS == "windows" {
		return unknown, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), autocomplete.CompletionTimeout)
	defer cancel()
	// 여기서는 종료 코드도 stderr 도 프로세스가 직접 준다 — 원격처럼 프레임에 실어 나를 것이
	// 없다. 세션 패널은 로컬 셸에서도 실패와 부재를 갈라야 하므로 같은 모양으로 채운다.
	//
	// stderr 상한은 원격 워커와 **같은 것을 쓴다** — 같은 값을 담는데 한쪽만 무제한이면 그쪽이
	// 사고 자리가 된다(말 많은 명령 하나가 예산이 끝날 때까지 메모리를 문다).
	stderr := sshcmd.NewBoundedBuffer(sshcmd.CompletionStderrLimit)
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	cmd.Stderr = stderr
	output, err := cmd.Output()
	exitCode := 0
	if err != nil {
		var exitError *exec.ExitError
		switch {
		// **신호로 죽은 것은 답이 아니다.** 예산이 다 되어 컨텍스트가 프로세스를 죽인 경우도
		// `*exec.ExitError` 로 오는데, 그때 `ExitCode()` 는 -1 이다. 그것을 종료 코드로 받아
		// 적고 오류를 삼키면, 시간이 초과된 질의가 "성공한 빈 결과" 로 올라가 화면이 다시
		// "없습니다" 라고 말한다 — 이 작업이 없애려던 바로 그 모양이다.
		case errors.As(err, &exitError) && exitError.ExitCode() >= 0:
			// 명령이 돌고 0 이 아닌 코드로 끝났다 — 실행 실패가 아니라 그 명령의 답이다.
			exitCode = exitError.ExitCode()
		case len(output) == 0:
			return unknown, err
		default:
			exitCode = sshcmd.ExitCodeUnknown
		}
	}
	out, truncated := autocomplete.CapOutput(output)
	stderrText, _ := autocomplete.CapOutput(stderr.Take())
	return sshcmd.CompletionOutput{
		Stdout:    []byte(out),
		Stderr:    []byte(stderrText),
		ExitCode:  exitCode,
		Truncated: truncated,
	}, nil
}

const (
	runHostCommandDefaultTimeout = 15 * time.Second
	runHostCommandMaxTimeout     = 120 * time.Second
	runHostCommandMaxBytes       = 64 * 1024
)

// RunHostCommand 은 보조 채널에서 명령을 돌려 stdout/stderr/exit 를 돌려준다(AI 의 조회 도구).
//
// **SSH 쪽과 같은 규약이다**(sshsession.Manager.RunHostCommand): 로그인 셸로 감싸 대화형
// 세션과 같은 PATH 를 얻고, 타임아웃을 재고, 출력에 상한을 둔다. 다른 것은 통로뿐이다 —
// 저쪽은 ssh.Client, 여기는 이 컴퓨터의 프로세스다.
//
// Windows 는 지원하지 않는다. RunCompletionCommand 과 같은 이유로 POSIX 셸이 없다 — 여기서
// 억지로 cmd/pwsh 를 부르면 AI 가 만든 sh 문법이 그대로 실패한다. 상위(runtime)가 이 세션
// 유형은 지원하지 않는다고 말하는 편이 낫다.
func (m *Manager) RunHostCommand(
	sessionID, command string,
	timeoutMs int,
) (string, string, int, bool, error) {
	if _, err := m.getSession(sessionID); err != nil {
		return "", "", -1, false, err
	}
	if runtime.GOOS == "windows" {
		return "", "", -1, false, errors.New("local shell command execution is not supported on Windows")
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = runHostCommandDefaultTimeout
	}
	if timeout > runHostCommandMaxTimeout {
		timeout = runHostCommandMaxTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	// 로그인 셸로 감싸는 이유는 SSH 쪽 주석과 같다 — 그냥 exec 하면 docker 처럼 rc 파일이
	// 넣어 주는 PATH 항목을 못 찾는다.
	cmd := exec.CommandContext(ctx, "/bin/sh", "-lc", command)
	stdout, stderr := sshcmd.NewBoundedBuffer(runHostCommandMaxBytes+1), sshcmd.NewBoundedBuffer(runHostCommandMaxBytes+1)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	runErr := cmd.Run()
	exitCode := 0
	var execErr error
	if runErr != nil {
		var exitError *exec.ExitError
		if errors.As(runErr, &exitError) {
			// 명령이 돌고 비-0 으로 끝났다 — 실행 실패가 아니다.
			exitCode = exitError.ExitCode()
		} else {
			// 타임아웃·시그널 등으로 종료 코드를 얻지 못한 경우. -1 이 그 뜻이다.
			exitCode = -1
			execErr = runErr
		}
	}
	outStr, outTrunc := capRunCommandOutput(stdout.Take())
	errStr, errTrunc := capRunCommandOutput(stderr.Take())
	return outStr, errStr, exitCode, outTrunc || errTrunc, execErr
}

func capRunCommandOutput(b []byte) (string, bool) {
	if len(b) <= runHostCommandMaxBytes {
		return string(b), false
	}
	return string(b[:runHostCommandMaxBytes]), true
}

// InstallShellIntegration arms the OSC 133 handshake filter and writes the
// integration init command into the interactive shell. The filter hides the
// command's echo until the first prompt marker is seen.
//
// **첫 프롬프트가 뜬 뒤에 쓴다.** 접속 직후는 셸이 아직 준비되지 않았다 — rc 파일(oh-my-zsh
// 등)이 도는 동안 tty 는 줄 편집기 없이 canonical 모드로 있고, 그 모드의 한 줄 입력 상한
// (MAX_CANON, 1024바이트)이 우리 스크립트보다 작아서 뒷부분과 끝의 CR 이 **버려진다**. 그래서
// 명령이 실행되지 않고(마커도 오지 않고) 원문이 두 번 화면에 남았다 — 한 번은 tty echo 로,
// 한 번은 프롬프트가 뜬 뒤 줄 편집기의 재출력으로. 재출력은 tty 가 폭마다 CR 을 끼워 넣어
// echo 걷어내기와도 글자가 맞지 않는다(실기기 로컬 터미널에서 그대로 재현된다).
//
// 프롬프트가 뜨면 줄 편집기가 raw 모드로 읽으므로 그 상한이 없다 — SSH 세션이 멀쩡했던 이유가
// 그것이다(원격 셸은 이미 프롬프트에 있다).
func (m *Manager) InstallShellIntegration(sessionID string) error {
	session, err := m.getSession(sessionID)
	if err != nil {
		return err
	}
	// 기동 인자로 이미 넣었으면 여기서 하지 않는다. stdin 으로 다시 쓰면 셸이 그 줄을 echo 하고,
	// 그것을 화면에서 걷어내는 과정에서 줄바꿈까지 사라져 conhost 와 화면의 커서가 어긋난다.
	if preinstalled, ok := session.runner.(shellIntegrationPreinstaller); ok &&
		preinstalled.ShellIntegrationPreinstalled() {
		return nil
	}
	// 로컬은 셸을 안다(실행 파일 이름) — 그 셸 것 하나만 보낸다.
	commands := autocomplete.ShellIntegrationInitLines(session.runner.ShellKind())
	if len(commands) == 0 {
		return nil
	}
	// 프롬프트를 못 알아본 경우에도 쓴다(테마에 따라 끝 글자가 목록에 없을 수 있다). 그때는
	// 이미 rc 가 끝나 줄 편집기가 올라와 있을 시간이라, 예전처럼 잘려 나갈 위험이 낮다 — 반대로
	// 쓰지 않으면 cwd·마커·자동완성이 조용히 전부 꺼진다.
	session.installGate.Arm(
		func([]byte) { m.writeShellIntegration(sessionID, commands, true) },
		func() { m.writeShellIntegration(sessionID, commands, false) },
	)
	return nil
}

// writeShellIntegration 은 echo 억제를 무장하고 init 명령을 쓴다. 게이트 콜백에서 불린다.
// atPrompt 는 프롬프트를 보고 쓰는 것인지다(그 경우에만 프롬프트 줄을 지운다).
func (m *Manager) writeShellIntegration(sessionID string, commands []string, atPrompt bool) {
	session, err := m.getSession(sessionID)
	if err != nil {
		return
	}
	// 걷어낼 echo 는 **지금 주입하는** 명령들이다. 기본값(bash·zsh)에 맡기면 로컬 PowerShell
	// 에서 마커 뒤 프롬프트 재출력이 그대로 남아 첫 줄에 프롬프트가 두 번 찍혔다.
	session.handshake.ArmForCommand(false, commands...)
	// 프롬프트를 보고 쓰는 대가로, 그 프롬프트가 이미 화면에 있다. 명령을 태우면 셸이 새
	// 프롬프트를 그리는데 echo 를 걷어내면서 그 사이 줄바꿈까지 사라져 한 줄에 프롬프트가 두 번
	// 남는다. 커서를 줄 앞으로 보내고 그 줄을 지워, 새 프롬프트가 같은 자리에 오게 한다.
	//
	// 프롬프트를 못 본 채로 쓰는 경우(기다림이 끝난 뒤)에는 지우지 않는다 — 그 줄에 무엇이 있는지
	// 모르는데 지우면 셸이 방금 찍은 글을 우리가 없애는 셈이다.
	if atPrompt {
		m.emitStream(
			protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID},
			[]byte("\r\x1b[2K"),
		)
	}
	for _, command := range commands {
		if err := session.runner.Write([]byte(command)); err != nil {
			// 쓰지 못했으면 붙잡고 있을 이유가 없다 — 그대로 두면 화면이 빈 채로 멈춘다.
			if flushed := session.handshake.Flush(); len(flushed) > 0 {
				m.emitStream(protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID}, flushed)
			}
			return
		}
	}
}

// ReinjectShellIntegration re-installs the OSC 133/7 hooks into the foreground
// shell after the user enters a subshell (sudo su, docker exec, ssh from the
// local shell), where the connect-time hooks are absent. It waits for the
// subshell prompt to settle before writing so it never corrupts input, then
// arms the echo-suppression handshake around the injected command. A non-bash/
// zsh subshell emits no marker and the handshake flush restores its output.
func (m *Manager) ReinjectShellIntegration(sessionID string, shell string) error {
	session, err := m.getSession(sessionID)
	if err != nil {
		return err
	}
	// 보낼 것이 있을 때만 무장한다 — 플랫폼이 아니라 셸이 기준이다(shouldArmSubshellReinject).
	if !shouldArmSubshellReinject(shell) {
		return nil
	}
	session.reinjectGate.Arm(
		func(tail []byte) { m.performShellIntegrationReinject(sessionID, session, shell, tail) },
		func() {},
	)
	return nil
}

func (m *Manager) performShellIntegrationReinject(
	sessionID string,
	session *sessionHandle,
	shell string,
	tail []byte,
) {
	if !m.HasSession(sessionID) {
		return
	}
	// 서브셸이 뜨지 않았다면(진입 명령이 실패해 원래 셸이 새 프롬프트를 그렸다면) 그 프롬프트에는
	// 우리 마커가 이미 붙어 있다. 그때는 보내지 않는다 — 통합은 살아 있고, 보내 봐야 프롬프트가
	// 한 번 더 남을 뿐이다.
	if autocomplete.PromptAlreadyIntegrated(tail) {
		return
	}
	// 셸을 모르면 먼저 묻는다 — 예전에는 겸용 스크립트를 여러 줄로 보냈고, 그것이 dash·busybox
	// 화면에 그대로 남았다. 이름은 알지만 지원하지 않는 셸(dash·ksh 등)이면 아무것도 보내지
	// 않는다 — 훅을 걸 방법이 없는 셸에 타이핑해 봐야 화면만 더럽힌다.
	if strings.TrimSpace(shell) == "" {
		if session.shellIntegrationUnsupported.Load() {
			return
		}
		m.probeShellThenReinject(sessionID, session, tail)
		return
	}
	commands := autocomplete.ShellIntegrationInitLines(shell)
	if len(commands) == 0 {
		return
	}
	session.handshake.ArmForCommand(false, commands...)
	// 프롬프트를 보고 쓰므로 그 프롬프트가 이미 화면에 있다. 접속 경로와 같은 이유로 그 줄을
	// 지운다 — 지우지 않으면 셸이 그리는 새 프롬프트가 같은 줄에 이어 붙어 두 번 찍힌다(bash 가
	// 그렇다. zsh 는 zle 가 스스로 지우고 다시 그려서 티가 안 났다).
	// 바깥 명령 블록도 함께 닫는다 — 여기서부터는 안쪽 셸이 자기 블록을 만든다.
	m.emitStream(
		protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID},
		[]byte(autocomplete.CommandFinishedMarker+"\r\x1b[2K"),
	)
	for _, command := range commands {
		if err := session.runner.Write([]byte(command)); err != nil {
			if flushed := session.handshake.Flush(); len(flushed) > 0 {
				m.emitStream(protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID}, flushed)
			}
			return
		}
	}
	time.AfterFunc(shellIntegrationHandshakeTimeout, func() {
		m.FlushShellIntegration(sessionID)
	})
}

// FlushShellIntegration releases any output the handshake filter is holding,
// used when the prompt marker never arrives within the handshake timeout so the
// user still sees whatever the shell produced.
func (m *Manager) FlushShellIntegration(sessionID string) {
	session, err := m.getSession(sessionID)
	if err != nil {
		return
	}
	if flushed := session.handshake.Flush(); len(flushed) > 0 {
		m.emitStream(protocol.StreamFrame{Type: protocol.StreamTypeData, SessionID: sessionID}, flushed)
	}
}

func (m *Manager) Resize(sessionID string, cols, rows int) error {
	session, err := m.getSession(sessionID)
	if err != nil {
		return err
	}

	cols, rows = normalizedSize(cols, rows)
	return session.runner.Resize(cols, rows)
}

func (m *Manager) Disconnect(sessionID string) error {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if !ok {
		m.mu.Unlock()
		return nil
	}
	session.disconnectRequested = true
	m.mu.Unlock()

	return session.runner.Kill()
}

func (m *Manager) waitForSession(sessionID string) {
	session, err := m.getSession(sessionID)
	if err != nil {
		return
	}

	exit, waitErr := session.runner.Wait()
	if !m.HasSession(sessionID) {
		return
	}

	// 프로그램이 끝났다. 흐름 제어로 멈춰 둔 읽기 루프에 PTY 가 받아 둔 출력이 남아 있을 수 있다.
	// closed 를 먼저 보내면 녹화·공유·탭이 그것을 버리므로, 멈춤을 풀고 다 읽은 뒤에 닫는다.
	session.exited.Store(true)
	m.flow.Stop(sessionID)
	drainStreams(session, localStreamQuiet, localStreamDrainLimit)

	disconnectRequested, _ := m.sessionFlags(sessionID)
	message := describeExit(exit, waitErr)
	if disconnectRequested {
		message = "client requested disconnect"
	}

	if !disconnectRequested && message != "" {
		m.emitSessionError(sessionID, message)
	}

	m.closeSession(sessionID, message)
}

// drainStreams 는 프로그램이 끝난 뒤 읽기 루프가 받아 둔 출력을 다 읽기를 기다린다.
//
// 끝(EOF)을 기다리지 않는다. Windows ConPTY 는 의사 콘솔을 닫기 전에는 출력이 끝나지 않고, macOS 의
// PTY 도 닫기 전까지 읽기가 막혀 있을 수 있다. 받아 둔 출력은 바로 읽히므로 quiet 동안 더 읽은 게
// 없으면 다 읽은 것으로 본다. 무슨 일이 있어도 탭은 닫혀야 하므로 limit 을 넘기지 않는다.
func drainStreams(handle *sessionHandle, quiet, limit time.Duration) {
	done := make(chan struct{})
	go func() {
		handle.streams.Wait()
		close(done)
	}()
	start := time.Now()
	ticker := time.NewTicker(quiet / 5)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case now := <-ticker.C:
			last := time.Unix(0, handle.lastRead.Load())
			if last.Before(start) {
				last = start
			}
			if now.Sub(last) >= quiet || now.Sub(start) >= limit {
				return
			}
		}
	}
}

const (
	// localStreamQuiet 동안 더 읽은 출력이 없으면 받아 둔 것을 다 읽은 것으로 본다.
	localStreamQuiet = 50 * time.Millisecond
	// localStreamDrainLimit 은 프로그램이 끝난 뒤 남은 출력을 기다리는 상한이다.
	localStreamDrainLimit = time.Second
)

func (m *Manager) stream(sessionID string, handle *sessionHandle, reader io.Reader) {
	defer handle.streams.Done()

	buffer := make([]byte, 4096)
	for {
		m.flow.Wait(sessionID, handle.closed)
		n, err := reader.Read(buffer)
		if n > 0 {
			handle.lastRead.Store(time.Now().UnixNano())
			chunk := make([]byte, n)
			copy(chunk, buffer[:n])
			// 주입 대기 중이면 raw 출력으로 프롬프트 안착을 감지한다(필터 전 관찰). 접속 직후
			// 설치와 서브셸 재주입이 각자의 문을 쓴다 — 무장하지 않은 쪽은 no-op 이다.
			handle.installGate.Observe(chunk)
			handle.reinjectGate.Observe(chunk)
			// 셸을 모를 때 나가는 "누구냐" 의 답. 필터가 이 답을 앵커로 삼아 버퍼를 버리므로
			// 필터 전에 봐야 한다.
			handle.shellProbe.Observe(chunk)
			// 통합 없는 셸에서 나오면(=바깥 프롬프트 마커가 다시 보이면) 표시를 지운다. 안 지우면
			// 그 세션의 다음 서브셸에 영영 묻지 않는다.
			if handle.shellIntegrationUnsupported.Load() &&
				bytes.Contains(chunk, []byte(autocomplete.PromptStartMarker)) {
				handle.shellIntegrationUnsupported.Store(false)
			}
			chunk = handle.handshake.Filter(chunk)
			// closed 를 보낸 뒤에 읽힌 것은 흘리지 않는다 — 받는 쪽(녹화·공유·탭)은 이미 닫았다. Windows 는
			// 정리하며 콘솔을 닫을 때 conhost 가 모드 해제 시퀀스(ESC[?9001l ESC[?1004l)를 내보낸다(실측).
			if len(chunk) > 0 && m.HasSession(sessionID) {
				m.emitStream(protocol.StreamFrame{
					Type:      protocol.StreamTypeData,
					SessionID: sessionID,
				}, chunk)
			}
		}

		if err != nil {
			if err != io.EOF && !handle.exited.Load() && m.HasSession(sessionID) {
				m.emitSessionError(sessionID, err.Error())
			}
			return
		}
	}
}

func (m *Manager) emitSessionError(sessionID, message string) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if !ok || session.errorNotified {
		m.mu.Unlock()
		return
	}
	session.errorNotified = true
	m.mu.Unlock()

	m.emit(protocol.Event{
		Type:      protocol.EventError,
		SessionID: sessionID,
		Payload: protocol.ErrorPayload{
			Message: message,
		},
	})
}

func (m *Manager) closeSession(sessionID string, message string) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()

	if !ok {
		return
	}

	// 기다리던 주입은 여기서 접는다. 세션이 사라졌으니 쓸 곳이 없고, 남겨 두면 타이머가 최대
	// 몇 초 더 살아 있다.
	session.installGate.Disarm()
	session.reinjectGate.Disarm()
	session.handshake.StopIdleFlush()
	m.flow.Stop(sessionID)
	close(session.closed)

	m.emit(protocol.Event{
		Type:      protocol.EventClosed,
		SessionID: sessionID,
		Payload: protocol.ClosedPayload{
			Message: message,
		},
	})

	go func() {
		// 읽기 루프가 끝나야 핸들을 닫을 수 있는데, Windows ConPTY 는 의사 콘솔을 닫기 전에는 출력이
		// 끝나지 않는다. 콘솔부터 닫지 않으면 둘이 서로를 기다려, 닫은 탭마다 conhost·읽기 루프·핸들이
		// 코어가 끝날 때까지 남았다(실측).
		if releaser, ok := session.runner.(consoleReleaser); ok {
			releaser.ReleaseConsole()
		}
		session.streams.Wait()
		_ = session.runner.Close()
	}()
}

func (m *Manager) sessionFlags(sessionID string) (disconnectRequested bool, errorNotified bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	session, ok := m.sessions[sessionID]
	if !ok {
		return false, false
	}
	return session.disconnectRequested, session.errorNotified
}

func (m *Manager) getSession(sessionID string) (*sessionHandle, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	session, ok := m.sessions[sessionID]
	if !ok {
		return nil, fmt.Errorf("local session %s not found", sessionID)
	}
	return session, nil
}
