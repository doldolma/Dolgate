package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/autocomplete"
	"dolssh/services/ssh-core/internal/hostkeytrust"
	"dolssh/services/ssh-core/internal/sshcmd"
	"dolssh/services/ssh-core/internal/sshconn"
	"dolssh/services/ssh-core/pkg/coretypes"
)

type stubSSHManager struct {
	// RefreshTmuxDetection 이 어느 세션으로 불렸는지. 감지 경로로 갔는지 확인한다.
	refreshedTmuxDetection string
	cancelledInFlight      []string
	hasSession             bool
	writeSession           string
	writeData              []byte
	resizeSession          string
	resizeCols             int
	resizeRows             int
	disconnectID           string
	challengeID            string
	responses              []string
	storedPasswordIndexes  []int
	completionOut          string
	completionTrun         bool
	completionExit         int
	completionErr          error
	installCount           int
	reinjectCount          int
	installErr             error
	runCommand             string
	runTimeoutMs           int
	runOut                 string
	runStderr              string
	runExit                int
	runTrunc               bool
	runErr                 error
}

func (stub *stubSSHManager) Connect(sessionID, requestID string, payload coretypes.ConnectPayload) error {
	return nil
}

func (stub *stubSSHManager) HasSession(sessionID string) bool { return stub.hasSession }
func (stub *stubSSHManager) WriteBytes(sessionID string, data []byte) error {
	stub.writeSession = sessionID
	stub.writeData = append([]byte(nil), data...)
	return nil
}
func (stub *stubSSHManager) Resize(sessionID string, cols, rows int) error {
	stub.resizeSession = sessionID
	stub.resizeCols = cols
	stub.resizeRows = rows
	return nil
}
func (stub *stubSSHManager) Disconnect(sessionID string) error {
	stub.disconnectID = sessionID
	return nil
}
func (stub *stubSSHManager) RespondKeyboardInteractive(
	sessionID string,
	payload coretypes.KeyboardInteractiveRespondPayload,
) error {
	stub.challengeID = payload.ChallengeID
	stub.responses = append([]string(nil), payload.Responses...)
	stub.storedPasswordIndexes = append([]int(nil), payload.StoredPasswordIndexes...)
	return nil
}
func (stub *stubSSHManager) CollectAutocomplete(string, int) (autocomplete.Result, error) {
	return autocomplete.Unsupported(), nil
}
func (stub *stubSSHManager) InstallShellIntegration(string) error {
	stub.installCount++
	return stub.installErr
}
func (stub *stubSSHManager) ReinjectShellIntegration(string, string) error {
	stub.reinjectCount++
	return nil
}
func (stub *stubSSHManager) FlushShellIntegration(string) {}
func (stub *stubSSHManager) RunCompletionCommand(
	_, _ string,
	_, _ bool,
) (sshcmd.CompletionOutput, error) {
	return sshcmd.CompletionOutput{
		Stdout:    []byte(stub.completionOut),
		ExitCode:  stub.completionExit,
		Truncated: stub.completionTrun,
	}, stub.completionErr
}
func (stub *stubSSHManager) RunHostCommand(sessionID, command string, timeoutMs int) (string, string, int, bool, error) {
	stub.runCommand = command
	stub.runTimeoutMs = timeoutMs
	return stub.runOut, stub.runStderr, stub.runExit, stub.runTrunc, stub.runErr
}
func (stub *stubSSHManager) KillTmuxSession(string, string) error { return nil }

func (stub *stubSSHManager) RefreshTmuxDetection(sessionID string) error {
	stub.refreshedTmuxDetection = sessionID
	return nil
}

type stubMoshManager struct {
	hasSession   bool
	writeSession string
	writeData    []byte
	resizeID     string
	resizeCols   int
	resizeRows   int
	disconnectID string
	challengeID  string
	responses    []string
}

func (stub *stubMoshManager) Connect(sessionID, requestID string, payload coretypes.ConnectPayload) error {
	return nil
}
func (stub *stubMoshManager) HasSession(sessionID string) bool { return stub.hasSession }
func (stub *stubMoshManager) WriteBytes(sessionID string, data []byte) error {
	stub.writeSession = sessionID
	stub.writeData = append([]byte(nil), data...)
	return nil
}
func (stub *stubMoshManager) Resize(sessionID string, cols, rows int) error {
	stub.resizeID = sessionID
	stub.resizeCols = cols
	stub.resizeRows = rows
	return nil
}
func (stub *stubMoshManager) Disconnect(sessionID string) error {
	stub.disconnectID = sessionID
	return nil
}
func (stub *stubMoshManager) RespondKeyboardInteractive(sessionID, challengeID string, responses []string) error {
	stub.challengeID = challengeID
	stub.responses = append([]string(nil), responses...)
	return nil
}

type stubAWSManager struct {
	// 서브셸 재주입이 여기까지 왔는지. 예전에는 runtime 이 그냥 지나쳤다.
	reinjectedShell string
	reinjectCount   int
	hasSession      bool
	writeSession    string
	writeData       []byte
	resizeID        string
	resizeCols      int
	resizeRows      int
	disconnectID    string
	signal          string
	shutdownCall    int
}

func (stub *stubAWSManager) Connect(sessionID, requestID string, payload coretypes.AWSConnectPayload) error {
	return nil
}
func (stub *stubAWSManager) HasSession(sessionID string) bool { return stub.hasSession }
func (stub *stubAWSManager) WriteBytes(sessionID string, data []byte) error {
	stub.writeSession = sessionID
	stub.writeData = append([]byte(nil), data...)
	return nil
}
func (stub *stubAWSManager) SendControlSignal(sessionID, signal string) error {
	stub.signal = signal
	return nil
}
func (stub *stubAWSManager) Resize(sessionID string, cols, rows int) error {
	stub.resizeID = sessionID
	stub.resizeCols = cols
	stub.resizeRows = rows
	return nil
}
func (stub *stubAWSManager) Disconnect(sessionID string) error {
	stub.disconnectID = sessionID
	return nil
}
func (stub *stubAWSManager) Shutdown() { stub.shutdownCall++ }
func (stub *stubAWSManager) CollectAutocomplete(string, int) (autocomplete.Result, error) {
	return autocomplete.Unsupported(), nil
}
func (stub *stubAWSManager) StopAutocomplete(string)              {}
func (stub *stubAWSManager) InstallShellIntegration(string) error { return nil }
func (stub *stubAWSManager) FlushShellIntegration(string)         {}
func (stub *stubAWSManager) ReinjectShellIntegration(_ string, shell string) error {
	stub.reinjectedShell = shell
	stub.reinjectCount++
	return nil
}

type stubLocalManager struct {
	// RunHostCommand 이 로컬로 라우팅됐는지(AI 조회 도구).
	hostCommandSession string
	hostCommandInput   string
	hasSession         bool
	writeSession       string
	resizeID           string
	disconnectID       string
	installShellCount  int
}

func (stub *stubLocalManager) Connect(sessionID, requestID string, payload coretypes.LocalConnectPayload) error {
	return nil
}
func (stub *stubLocalManager) HasSession(sessionID string) bool { return stub.hasSession }
func (stub *stubLocalManager) WriteBytes(sessionID string, data []byte) error {
	stub.writeSession = sessionID
	return nil
}
func (stub *stubLocalManager) Resize(sessionID string, cols, rows int) error {
	stub.resizeID = sessionID
	return nil
}
func (stub *stubLocalManager) Disconnect(sessionID string) error {
	stub.disconnectID = sessionID
	return nil
}
func (stub *stubLocalManager) CollectAutocomplete(string, int) (autocomplete.Result, error) {
	return autocomplete.Unsupported(), nil
}
func (stub *stubLocalManager) InstallShellIntegration(string) error {
	stub.installShellCount++
	return nil
}
func (stub *stubLocalManager) ReinjectShellIntegration(string, string) error { return nil }
func (stub *stubLocalManager) FlushShellIntegration(string)                  {}
func (stub *stubLocalManager) RunCompletionCommand(
	_, _ string,
	_, _ bool,
) (sshcmd.CompletionOutput, error) {
	return sshcmd.CompletionOutput{}, nil
}

func (stub *stubLocalManager) RunHostCommand(
	sessionID, command string,
	_ int,
) (string, string, int, bool, error) {
	stub.hostCommandSession = sessionID
	stub.hostCommandInput = command
	return "local-out", "local-err", 0, false, nil
}

type stubSerialManager struct {
	hasSession   bool
	writeSession string
	control      string
	disconnectID string
}

func (stub *stubSerialManager) Connect(sessionID, requestID string, payload coretypes.SerialConnectPayload) error {
	return nil
}
func (stub *stubSerialManager) ListPorts(requestID string, payload coretypes.SerialListPortsPayload) error {
	return nil
}
func (stub *stubSerialManager) HasSession(sessionID string) bool { return stub.hasSession }
func (stub *stubSerialManager) WriteBytes(sessionID string, data []byte) error {
	stub.writeSession = sessionID
	return nil
}
func (stub *stubSerialManager) Control(sessionID, action string, enabled *bool) error {
	stub.control = action
	return nil
}
func (stub *stubSerialManager) Resize(sessionID string, cols, rows int) error { return nil }
func (stub *stubSerialManager) Disconnect(sessionID string) error {
	stub.disconnectID = sessionID
	return nil
}

type stubSFTPService struct {
	hostKeyTrustPrompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc
	cancelledInFlight  []string
	responded          bool
	cancelled          bool
	cancelErr          error
	connectID          string
	shutdownCall       int
	attachID           string
	attachClient       *ssh.Client
}

func (stub *stubSFTPService) Attach(endpointID, requestID string, client *ssh.Client, closed <-chan struct{}) error {
	stub.attachID = endpointID
	stub.attachClient = client
	return nil
}

func (stub *stubSFTPService) Connect(endpointID, requestID string, payload coretypes.SFTPConnectPayload) error {
	stub.connectID = endpointID
	return nil
}
func (stub *stubSFTPService) Disconnect(endpointID, requestID string) error { return nil }
func (stub *stubSFTPService) RespondKeyboardInteractive(endpointID, challengeID string, responses []string) error {
	stub.responded = true
	return nil
}
func (stub *stubSFTPService) CancelKeyboardInteractive(endpointID, challengeID string) error {
	stub.cancelled = true
	return stub.cancelErr
}
func (stub *stubSFTPService) List(endpointID, requestID string, payload coretypes.SFTPListPayload) error {
	return nil
}
func (stub *stubSFTPService) Mkdir(endpointID, requestID string, payload coretypes.SFTPMkdirPayload) error {
	return nil
}
func (stub *stubSFTPService) Rename(endpointID, requestID string, payload coretypes.SFTPRenamePayload) error {
	return nil
}
func (stub *stubSFTPService) Chmod(endpointID, requestID string, payload coretypes.SFTPChmodPayload) error {
	return nil
}
func (stub *stubSFTPService) Chown(endpointID, requestID string, payload coretypes.SFTPChownPayload) error {
	return nil
}
func (stub *stubSFTPService) ListPrincipals(endpointID, requestID string, payload coretypes.SFTPListPrincipalsPayload) error {
	return nil
}
func (stub *stubSFTPService) Delete(endpointID, requestID string, payload coretypes.SFTPDeletePayload) error {
	return nil
}
func (stub *stubSFTPService) ReadFile(endpointID, requestID string, payload coretypes.SFTPReadFilePayload) error {
	return nil
}
func (stub *stubSFTPService) WriteFile(endpointID, requestID string, payload coretypes.SFTPWriteFilePayload) error {
	return nil
}
func (stub *stubSFTPService) StartTransfer(jobID string, payload coretypes.SFTPTransferStartPayload) error {
	return nil
}
func (stub *stubSFTPService) CancelTransfer(jobID string) error { return nil }
func (stub *stubSFTPService) PauseTransfer(jobID string) error  { return nil }
func (stub *stubSFTPService) ResumeTransfer(jobID string) error { return nil }
func (stub *stubSFTPService) Shutdown()                         { stub.shutdownCall++ }

type stubContainersService struct {
	hostKeyTrustPrompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc
	cancelledInFlight  []string
	responded          bool
	cancelled          bool
	startWithClient    bool
	takeClientCalled   string
	shutdownCall       int
	client             *ssh.Client
}

func (stub *stubContainersService) Connect(endpointID, requestID string, payload coretypes.ContainersConnectPayload) error {
	return nil
}
func (stub *stubContainersService) Disconnect(endpointID, requestID string) error { return nil }
func (stub *stubContainersService) TakeClient(endpointID string) (*ssh.Client, error) {
	stub.takeClientCalled = endpointID
	return stub.client, nil
}
func (stub *stubContainersService) RespondKeyboardInteractive(endpointID, challengeID string, responses []string) error {
	stub.responded = true
	return nil
}
func (stub *stubContainersService) CancelKeyboardInteractive(endpointID, challengeID string) error {
	stub.cancelled = true
	return nil
}
func (stub *stubContainersService) List(endpointID, requestID string) error { return nil }
func (stub *stubContainersService) Inspect(endpointID, requestID string, payload coretypes.ContainersInspectPayload) error {
	return nil
}
func (stub *stubContainersService) Logs(endpointID, requestID string, payload coretypes.ContainersLogsPayload) error {
	return nil
}
func (stub *stubContainersService) Start(endpointID, requestID string, payload coretypes.ContainersActionPayload) error {
	return nil
}
func (stub *stubContainersService) Stop(endpointID, requestID string, payload coretypes.ContainersActionPayload) error {
	return nil
}
func (stub *stubContainersService) Restart(endpointID, requestID string, payload coretypes.ContainersActionPayload) error {
	return nil
}
func (stub *stubContainersService) Remove(endpointID, requestID string, payload coretypes.ContainersActionPayload) error {
	return nil
}
func (stub *stubContainersService) Stats(endpointID, requestID string, payload coretypes.ContainersStatsPayload) error {
	return nil
}
func (stub *stubContainersService) SearchLogs(endpointID, requestID string, payload coretypes.ContainersSearchLogsPayload) error {
	return nil
}
func (stub *stubContainersService) Shutdown() { stub.shutdownCall++ }

type stubForwardingService struct {
	hostKeyTrustPrompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc
	cancelledInFlight  []string
	respondErr         error
	responded          bool
	cancelled          bool
	cancelErr          error
	startedRuleID      string
	startedWith        bool
	stoppedRuleID      string
	shutdownCall       int
}

func (stub *stubForwardingService) RespondKeyboardInteractive(endpointID, challengeID string, responses []string) error {
	stub.responded = true
	return stub.respondErr
}
func (stub *stubForwardingService) CancelKeyboardInteractive(endpointID, challengeID string) error {
	stub.cancelled = true
	return stub.cancelErr
}
func (stub *stubForwardingService) Start(ruleID, requestID string, payload coretypes.PortForwardStartPayload) error {
	stub.startedRuleID = ruleID
	return nil
}
func (stub *stubForwardingService) StartWithClient(ruleID, requestID string, payload coretypes.PortForwardStartPayload, client *ssh.Client) error {
	stub.startedRuleID = ruleID
	stub.startedWith = true
	return nil
}
func (stub *stubForwardingService) Stop(ruleID, requestID string) error {
	stub.stoppedRuleID = ruleID
	return nil
}
func (stub *stubForwardingService) Shutdown() { stub.shutdownCall++ }

type stubSSMForwardingService struct {
	shutdownCall int
}

func (stub *stubSSMForwardingService) Start(ruleID, requestID string, payload coretypes.SSMPortForwardStartPayload) error {
	return nil
}
func (stub *stubSSMForwardingService) Stop(ruleID, requestID string) error { return nil }
func (stub *stubSSMForwardingService) Shutdown()                           { stub.shutdownCall++ }

func TestRuntimeRoutesSessionIOResizeDisconnectAndSignals(t *testing.T) {
	sshManager := &stubSSHManager{}
	moshManager := &stubMoshManager{}
	awsManager := &stubAWSManager{hasSession: true}
	localManager := &stubLocalManager{}
	serialManager := &stubSerialManager{}
	runtime := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		sshManager,
		moshManager,
		awsManager,
		localManager,
		serialManager,
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.SendSessionInput("session-aws", []byte("ls\r")); err != nil {
		t.Fatalf("SendSessionInput() error = %v", err)
	}
	if awsManager.writeSession != "session-aws" || string(awsManager.writeData) != "ls\r" {
		t.Fatalf("AWS manager did not receive input: %#v", awsManager)
	}

	if err := runtime.ResizeSession("session-aws", coretypes.ResizePayload{Cols: 140, Rows: 42}); err != nil {
		t.Fatalf("ResizeSession() error = %v", err)
	}
	if awsManager.resizeID != "session-aws" || awsManager.resizeCols != 140 || awsManager.resizeRows != 42 {
		t.Fatalf("AWS manager did not receive resize: %#v", awsManager)
	}

	if err := runtime.SendControlSignal("session-aws", coretypes.ControlSignalPayload{Signal: "SIGINT"}); err != nil {
		t.Fatalf("SendControlSignal() error = %v", err)
	}
	if awsManager.signal != "SIGINT" {
		t.Fatalf("expected SIGINT to be forwarded, got %q", awsManager.signal)
	}

	if err := runtime.DisconnectSession("session-aws"); err != nil {
		t.Fatalf("DisconnectSession() error = %v", err)
	}
	if awsManager.disconnectID != "session-aws" {
		t.Fatalf("expected AWS disconnect, got %#v", awsManager)
	}

	awsManager.hasSession = false
	localManager.hasSession = true
	if err := runtime.SendSessionInput("session-local", []byte("pwd\r")); err != nil {
		t.Fatalf("SendSessionInput() local error = %v", err)
	}
	if localManager.writeSession != "session-local" {
		t.Fatalf("expected local manager write, got %#v", localManager)
	}

	localManager.hasSession = false
	serialManager.hasSession = true
	if err := runtime.SendSessionInput("session-serial", []byte("help\r")); err != nil {
		t.Fatalf("SendSessionInput() serial error = %v", err)
	}
	if serialManager.writeSession != "session-serial" {
		t.Fatalf("expected serial manager write, got %#v", serialManager)
	}

	serialManager.hasSession = false
	sshManager.hasSession = true
	if err := runtime.SendSessionInput("session-ssh", []byte("uname -a\r")); err != nil {
		t.Fatalf("SendSessionInput() ssh error = %v", err)
	}
	if sshManager.writeSession != "session-ssh" || string(sshManager.writeData) != "uname -a\r" {
		t.Fatalf("expected SSH manager write, got %#v", sshManager)
	}

	// mosh 세션은 switch에서 가장 먼저 분기되어 ssh보다 우선한다.
	sshManager.hasSession = false
	moshManager.hasSession = true
	if err := runtime.SendSessionInput("session-mosh", []byte("top\r")); err != nil {
		t.Fatalf("SendSessionInput() mosh error = %v", err)
	}
	if moshManager.writeSession != "session-mosh" || string(moshManager.writeData) != "top\r" {
		t.Fatalf("expected mosh manager write, got %#v", moshManager)
	}
	if err := runtime.ResizeSession("session-mosh", coretypes.ResizePayload{Cols: 100, Rows: 30}); err != nil {
		t.Fatalf("ResizeSession() mosh error = %v", err)
	}
	if moshManager.resizeID != "session-mosh" || moshManager.resizeCols != 100 || moshManager.resizeRows != 30 {
		t.Fatalf("expected mosh resize, got %#v", moshManager)
	}
	if err := runtime.DisconnectSession("session-mosh"); err != nil {
		t.Fatalf("DisconnectSession() mosh error = %v", err)
	}
	if moshManager.disconnectID != "session-mosh" {
		t.Fatalf("expected mosh disconnect, got %#v", moshManager)
	}
}

// 목록을 다시 읽는 통로가 상태에 따라 다르다. control mode 로 붙어 있으면 control 채널이
// 목록의 주인이고, attach 전 감지 상태에는 그 통로가 없어 보조 exec 로 다시 훑어야 한다.
// 감지 상태에서 control 채널을 부르면 조용히 아무 일도 일어나지 않는다(그게 이 갈래의 이유다).
func TestTmuxRefreshSessionsUsesDetectionPathWithoutControlSession(t *testing.T) {
	sshManager := &stubSSHManager{}
	runtime := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		sshManager,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.TmuxRefreshSessions("session-plain"); err != nil {
		t.Fatalf("TmuxRefreshSessions() error = %v", err)
	}
	if sshManager.refreshedTmuxDetection != "session-plain" {
		t.Fatalf(
			"detection refresh not routed to the SSH manager: %q",
			sshManager.refreshedTmuxDetection,
		)
	}
}

func TestRuntimeRunCommandEmitsResultForSSHSession(t *testing.T) {
	var events []coretypes.Event
	sshManager := &stubSSHManager{
		hasSession: true,
		runOut:     "hello\n",
		runStderr:  "warn\n",
		runExit:    3,
		runTrunc:   true,
	}
	runtime := newRuntimeWithDeps(
		func(e coretypes.Event) { events = append(events, e) },
		func(coretypes.StreamFrame, []byte) {},
		sshManager,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.RunCommand("session-ssh", "req-1", "df -h", 5000); err != nil {
		t.Fatalf("RunCommand() error = %v", err)
	}
	if sshManager.runCommand != "df -h" || sshManager.runTimeoutMs != 5000 {
		t.Fatalf("SSH manager did not receive command: %#v", sshManager)
	}
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	ev := events[0]
	if ev.Type != coretypes.EventRunCommandResult || ev.RequestID != "req-1" || ev.SessionID != "session-ssh" {
		t.Fatalf("unexpected event envelope: %#v", ev)
	}
	payload, ok := ev.Payload.(coretypes.RunCommandResultPayload)
	if !ok {
		t.Fatalf("unexpected payload type: %#v", ev.Payload)
	}
	if payload.Stdout != "hello\n" || payload.Stderr != "warn\n" || payload.ExitCode != 3 || !payload.Truncated || payload.Error != "" {
		t.Fatalf("unexpected result payload: %#v", payload)
	}
}

// stubSSHResultManager 는 스트림마다 끝부분과 전체 길이까지 주는 SSH 매니저 대역이다(sshsession.Manager 처럼).
type stubSSHResultManager struct {
	*stubSSHManager
	result   sshcmd.HostCommandResult
	err      error
	started  chan context.Context
	finished chan struct{}
}

func (stub *stubSSHResultManager) RunHostCommandResult(
	ctx context.Context,
	_, command string,
	timeoutMs int,
) (sshcmd.HostCommandResult, error) {
	stub.runCommand = command
	stub.runTimeoutMs = timeoutMs
	if stub.started != nil {
		stub.started <- ctx
		<-ctx.Done()
		close(stub.finished)
		return sshcmd.HostCommandResult{ExitCode: -1}, ctx.Err()
	}
	return stub.result, stub.err
}

// stubSSHRootManager 는 root 로도 돌릴 수 있는 SSH 매니저 대역이다(sshsession.Manager 처럼).
type stubSSHRootManager struct {
	*stubSSHResultManager
	rootCommand  string
	rootPassword string
}

func (stub *stubSSHRootManager) RunHostCommandAsRoot(
	_ context.Context,
	_, command string,
	_ int,
	password string,
) (sshcmd.HostCommandResult, error) {
	stub.rootCommand = command
	stub.rootPassword = password
	return sshcmd.HostCommandResult{Stderr: sshcmd.HostCommandStream{Text: "sudo: a password is required\n"}, ExitCode: -1}, sshcmd.ErrSudoPasswordUnavailable
}

// sudo 는 root 로 돌릴 수 있는 매니저에게만 간다. 보통 경로로 떨어지면 명령이 조용히 사용자 권한으로 돈다.
func TestRuntimeRunCommandSudoGoesToTheRootRunnerOnly(t *testing.T) {
	events := make(chan coretypes.Event, 2)
	manager := &stubSSHRootManager{stubSSHResultManager: &stubSSHResultManager{stubSSHManager: &stubSSHManager{hasSession: true}}}
	runtime := runCommandRuntime(manager, func(e coretypes.Event) { events <- e })
	runtime.StartCommand("session-ssh", "req-1", coretypes.RunCommandPayload{Command: "systemctl restart app", Sudo: true, SudoPassword: "typed"})
	payload := (<-events).Payload.(coretypes.RunCommandResultPayload)
	if manager.rootCommand != "systemctl restart app" || manager.rootPassword != "typed" || manager.runCommand != "" {
		t.Fatalf("root=%q password=%q plain=%q", manager.rootCommand, manager.rootPassword, manager.runCommand)
	}
	if payload.Error != sshcmd.ErrSudoPasswordUnavailable.Error() || payload.Stderr != "sudo: a password is required\n" {
		t.Fatalf("payload = %#v, want the sudo error with what sudo said", payload)
	}

	plain := &stubSSHResultManager{stubSSHManager: &stubSSHManager{hasSession: true}}
	runtime = runCommandRuntime(plain, func(e coretypes.Event) { events <- e })
	runtime.StartCommand("session-ssh", "req-2", coretypes.RunCommandPayload{Command: "id", Sudo: true})
	payload = (<-events).Payload.(coretypes.RunCommandResultPayload)
	if plain.runCommand != "" || payload.Error != errSudoUnsupported.Error() || payload.ExitCode != -1 {
		t.Fatalf("plain=%q payload=%#v", plain.runCommand, payload)
	}
}

// stubSSHClientManager 는 열린 세션의 SSH 연결을 내주는 SSH 매니저다(sessionClientSource).
type stubSSHClientManager struct {
	*stubSSHManager
	client *ssh.Client
	asked  string
}

func (stub *stubSSHClientManager) SessionClient(sessionID string) (*ssh.Client, <-chan struct{}, error) {
	stub.asked = sessionID
	return stub.client, make(chan struct{}), nil
}

// SFTP 는 SSH 연결을 가진 세션에만 붙인다. 세션이 없거나 연결을 내줄 수 없는 매니저면 붙이지 않고 그렇다고 알린다.
func TestRuntimeAttachSFTPUsesTheSessionsOwnConnection(t *testing.T) {
	client := &ssh.Client{}
	manager := &stubSSHClientManager{stubSSHManager: &stubSSHManager{hasSession: true}, client: client}
	sftp := &stubSFTPService{}
	runtime := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		manager,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		sftp,
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)
	if err := runtime.AttachSFTP("endpoint-1", "req-1", coretypes.SFTPAttachPayload{SessionID: "session-1"}); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if manager.asked != "session-1" || sftp.attachID != "endpoint-1" || sftp.attachClient != client {
		t.Fatalf("asked=%q attach=%q client=%p", manager.asked, sftp.attachID, sftp.attachClient)
	}

	manager.hasSession = false
	sftp.attachID = ""
	if err := runtime.AttachSFTP("endpoint-2", "req-2", coretypes.SFTPAttachPayload{SessionID: "gone"}); !errors.Is(err, errSFTPAttachUnsupported) || sftp.attachID != "" {
		t.Fatalf("missing session: err=%v attach=%q", err, sftp.attachID)
	}

	plain := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		&stubSSHManager{hasSession: true},
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		sftp,
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)
	if err := plain.AttachSFTP("endpoint-3", "req-3", coretypes.SFTPAttachPayload{SessionID: "session-1"}); !errors.Is(err, errSFTPAttachUnsupported) || sftp.attachID != "" {
		t.Fatalf("manager without connections: err=%v attach=%q", err, sftp.attachID)
	}
}

func runCommandRuntime(ssh sshSessionManager, emit func(coretypes.Event)) *Runtime {
	return newRuntimeWithDeps(
		emit,
		func(coretypes.StreamFrame, []byte) {},
		ssh,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)
}

// 상한을 넘은 스트림만 끝부분·전체 길이·잘림 표시를 새 필드로 싣는다. 앞의 필드는 예전 그대로다.
func TestRuntimeRunCommandAddsTheTailOfCutStreamsOnly(t *testing.T) {
	var events []coretypes.Event
	manager := &stubSSHResultManager{
		stubSSHManager: &stubSSHManager{hasSession: true},
		result: sshcmd.HostCommandResult{
			Stdout:   sshcmd.HostCommandStream{Text: "head", Truncated: true, Tail: "the end\n", Bytes: 300000},
			Stderr:   sshcmd.HostCommandStream{Text: "complete stderr"},
			ExitCode: 2,
		},
	}
	runtime := runCommandRuntime(manager, func(e coretypes.Event) { events = append(events, e) })
	if err := runtime.RunCommand("session-ssh", "req-1", "cat big", 5000); err != nil {
		t.Fatalf("RunCommand() error = %v", err)
	}
	if manager.runCommand != "cat big" || manager.runTimeoutMs != 5000 || len(events) != 1 {
		t.Fatalf("command=%q timeout=%d events=%d", manager.runCommand, manager.runTimeoutMs, len(events))
	}
	payload := events[0].Payload.(coretypes.RunCommandResultPayload)
	want := coretypes.RunCommandResultPayload{
		Stdout:          "head",
		Stderr:          "complete stderr",
		ExitCode:        2,
		Truncated:       true,
		StdoutTruncated: true,
		StdoutTail:      "the end\n",
		StdoutBytes:     300000,
	}
	if payload != want {
		t.Fatalf("payload = %#v", payload)
	}
	// 다 받은 스트림의 키는 아예 없다 — 옛 코어와 같은 모양이라 앱이 표시가 있는 스트림만 잘렸다고 본다.
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var keys map[string]any
	if err := json.Unmarshal(encoded, &keys); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"stdoutTruncated", "stdoutTail", "stdoutBytes", "truncated"} {
		if _, ok := keys[key]; !ok {
			t.Fatalf("%s 가 빠졌다: %s", key, encoded)
		}
	}
	for _, key := range []string{"stderrTruncated", "stderrTail", "stderrBytes"} {
		if _, ok := keys[key]; ok {
			t.Fatalf("다 받은 stderr 에 %s 가 실렸다: %s", key, encoded)
		}
	}

	// stderr 만 잘렸어도 합친 truncated 가 켜진다(앱 안 AI 의 inspect_command 가 이것으로 잘렸다고 적는다).
	// stderr 쪽 새 키만 있고 다 받은 stdout 쪽 키는 없다.
	events = nil
	manager.result = sshcmd.HostCommandResult{
		Stdout: sshcmd.HostCommandStream{Text: "complete stdout"},
		Stderr: sshcmd.HostCommandStream{Text: "err head", Truncated: true, Tail: "err end\n", Bytes: 400000},
	}
	if err := runtime.RunCommand("session-ssh", "req-3", "make", 0); err != nil {
		t.Fatal(err)
	}
	stderrOnly := events[0].Payload.(coretypes.RunCommandResultPayload)
	if stderrOnly != (coretypes.RunCommandResultPayload{
		Stdout:          "complete stdout",
		Stderr:          "err head",
		Truncated:       true,
		StderrTruncated: true,
		StderrTail:      "err end\n",
		StderrBytes:     400000,
	}) {
		t.Fatalf("stderr 만 잘린 payload = %#v", stderrOnly)
	}
	encoded, _ = json.Marshal(stderrOnly)
	keys = nil
	if err := json.Unmarshal(encoded, &keys); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"stdoutTruncated", "stdoutTail", "stdoutBytes"} {
		if _, ok := keys[key]; ok {
			t.Fatalf("다 받은 stdout 에 %s 가 실렸다: %s", key, encoded)
		}
	}

	// 아무것도 잘리지 않았으면 새 키도 truncated 도 없다.
	events = nil
	manager.result = sshcmd.HostCommandResult{Stdout: sshcmd.HostCommandStream{Text: "ok"}}
	if err := runtime.RunCommand("session-ssh", "req-2", "true", 0); err != nil {
		t.Fatal(err)
	}
	encoded, _ = json.Marshal(events[0].Payload)
	if string(encoded) != `{"stdout":"ok","stderr":"","exitCode":0}` {
		t.Fatalf("잘리지 않은 결과: %s", encoded)
	}
}

// 끝부분을 주지 않는 매니저(RunHostCommand 만 있는 경로)는 합친 truncated 만 싣는다 — 스트림별 표시를
// 지어내지 않는다.
func TestRuntimeRunCommandWithoutStreamDetailKeepsTheCombinedFlag(t *testing.T) {
	var events []coretypes.Event
	runtime := runCommandRuntime(
		&stubSSHManager{hasSession: true, runOut: "out", runTrunc: true},
		func(e coretypes.Event) { events = append(events, e) },
	)
	if err := runtime.RunCommand("session-ssh", "req-1", "ls", 0); err != nil {
		t.Fatal(err)
	}
	payload := events[0].Payload.(coretypes.RunCommandResultPayload)
	if payload != (coretypes.RunCommandResultPayload{Stdout: "out", Truncated: true}) {
		t.Fatalf("payload = %#v", payload)
	}
}

// 끝부분까지 주는 경로로 바꿔도 취소는 그대로 명령에 닿아야 한다(StartCommand → CancelCommand).
func TestRuntimeCancelCommandReachesTheResultRunner(t *testing.T) {
	events := make(chan coretypes.Event, 1)
	manager := &stubSSHResultManager{
		stubSSHManager: &stubSSHManager{hasSession: true},
		started:        make(chan context.Context, 1),
		finished:       make(chan struct{}),
	}
	runtime := runCommandRuntime(manager, func(e coretypes.Event) { events <- e })
	runtime.StartCommand("session-ssh", "req-1", coretypes.RunCommandPayload{Command: "sleep 100"})
	select {
	case <-manager.started:
	case <-time.After(3 * time.Second):
		t.Fatal("명령이 시작되지 않았다")
	}
	runtime.CancelCommand("session-ssh", "req-1")
	select {
	case <-manager.finished:
	case <-time.After(3 * time.Second):
		t.Fatal("취소가 명령에 닿지 않았다")
	}
	select {
	case event := <-events:
		payload := event.Payload.(coretypes.RunCommandResultPayload)
		if event.RequestID != "req-1" || payload.ExitCode != -1 || payload.Error == "" {
			t.Fatalf("취소된 명령의 결과: %#v", event)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("취소된 명령의 결과가 오지 않았다")
	}
}

// streamingSSHManager 는 명령을 돌리는 동안 ctx 의 출력 스트림에 쓰는 SSH 매니저 대역이다(sshcmd.Capture 처럼).
type streamingSSHManager struct {
	*stubSSHManager
	err error
}

func (stub *streamingSSHManager) RunHostCommandResult(
	ctx context.Context,
	_, _ string,
	_ int,
) (sshcmd.HostCommandResult, error) {
	stream := sshcmd.OutputStreamFrom(ctx)
	if stream == nil {
		return sshcmd.HostCommandResult{Stdout: sshcmd.HostCommandStream{Text: "all\n"}}, stub.err
	}
	_, _ = stream.Writer(sshcmd.StreamStdout).Write([]byte("partial "))
	time.Sleep(150 * time.Millisecond)
	_, _ = stream.Writer(sshcmd.StreamStdout).Write([]byte("more\n"))
	_, _ = stream.Writer(sshcmd.StreamStderr).Write([]byte{0xff, 'x'})
	return sshcmd.HostCommandResult{Stdout: sshcmd.HostCommandStream{Text: "partial more\n"}, ExitCode: -1}, stub.err
}

// Stream 을 청한 명령은 결과보다 먼저 출력 조각을 다 보낸다(바이트 그대로, base64). 청하지 않으면 예전처럼 결과
// 하나뿐이다. 취소로 그만두었고 원격 명령이 멈춘 것을 확인했으면 결과에 그렇다고 적는다.
func TestRuntimeRunCommandStreamsOutputBeforeTheResult(t *testing.T) {
	var events []coretypes.Event
	stopped := &sshcmd.StoppedError{Cause: context.Canceled, Stopped: true}
	runtime := runCommandRuntime(&streamingSSHManager{stubSSHManager: &stubSSHManager{hasSession: true}, err: stopped},
		func(e coretypes.Event) { events = append(events, e) })
	if err := runtime.runCommand(context.Background(), "session-ssh", "req-1", coretypes.RunCommandPayload{Command: "make", Stream: true}); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr []byte
	for i, event := range events {
		if event.RequestID != "req-1" || event.SessionID != "session-ssh" {
			t.Fatalf("event %d envelope %#v", i, event)
		}
		if i == len(events)-1 {
			result, ok := event.Payload.(coretypes.RunCommandResultPayload)
			if event.Type != coretypes.EventRunCommandResult || !ok || !result.Stopped || result.Error != context.Canceled.Error() {
				t.Fatalf("last event %#v", event)
			}
			continue
		}
		chunk, ok := event.Payload.(coretypes.RunCommandOutputPayload)
		if event.Type != coretypes.EventRunCommandOutput || !ok {
			t.Fatalf("event %d %#v", i, event)
		}
		data, err := base64.StdEncoding.DecodeString(chunk.Data)
		if err != nil {
			t.Fatal(err)
		}
		if chunk.Stream == "stdout" {
			stdout = append(stdout, data...)
		} else {
			stderr = append(stderr, data...)
		}
	}
	if string(stdout) != "partial more\n" || string(stderr) != "\xffx" || len(events) < 3 {
		t.Fatalf("stdout %q stderr %q in %d events", stdout, stderr, len(events))
	}

	events = nil
	runtime = runCommandRuntime(&streamingSSHManager{stubSSHManager: &stubSSHManager{hasSession: true}},
		func(e coretypes.Event) { events = append(events, e) })
	if err := runtime.runCommand(context.Background(), "session-ssh", "req-2", coretypes.RunCommandPayload{Command: "make"}); err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || events[0].Type != coretypes.EventRunCommandResult || events[0].Payload.(coretypes.RunCommandResultPayload).Stopped {
		t.Fatalf("without stream %#v", events)
	}
}

func TestRuntimeRunCommandRejectsUnsupportedSession(t *testing.T) {
	var events []coretypes.Event
	// AWS SSM session present, but run_command has no auxiliary exec channel there.
	runtime := newRuntimeWithDeps(
		func(e coretypes.Event) { events = append(events, e) },
		func(coretypes.StreamFrame, []byte) {},
		&stubSSHManager{hasSession: false},
		&stubMoshManager{},
		&stubAWSManager{hasSession: true},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.RunCommand("session-aws", "req-2", "ls", 0); err != nil {
		t.Fatalf("RunCommand() error = %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	payload, ok := events[0].Payload.(coretypes.RunCommandResultPayload)
	if !ok {
		t.Fatalf("unexpected payload type: %#v", events[0].Payload)
	}
	if payload.Error == "" || payload.ExitCode != -1 {
		t.Fatalf("expected unsupported-session error payload, got %#v", payload)
	}
}

// AI 의 조회 도구는 보조 채널로 로그인 셸을 돌릴 수 있는 전송에서만 가능하다. 로컬 셸도
// 그 통로가 있는데(localsession.RunHostCommand) 예전에는 SSH 만 보고 거절했다.
func TestRunCommandRoutesLocalSessionsToTheLocalManager(t *testing.T) {
	var events []coretypes.Event
	localManager := &stubLocalManager{hasSession: true}
	runtime := newRuntimeWithDeps(
		func(event coretypes.Event) { events = append(events, event) },
		func(coretypes.StreamFrame, []byte) {},
		&stubSSHManager{},
		&stubMoshManager{},
		&stubAWSManager{},
		localManager,
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.RunCommand("session-local", "req-1", "uname -a", 0); err != nil {
		t.Fatalf("RunCommand() error = %v", err)
	}
	if localManager.hostCommandSession != "session-local" ||
		localManager.hostCommandInput != "uname -a" {
		t.Fatalf("local manager did not receive the command: %#v", localManager)
	}
	if len(events) != 1 {
		t.Fatalf("expected one result event, got %d", len(events))
	}
	payload, ok := events[0].Payload.(coretypes.RunCommandResultPayload)
	if !ok {
		t.Fatalf("unexpected payload type: %#v", events[0].Payload)
	}
	// 거절이 아니라 실제 결과가 나가야 한다.
	if payload.Error != "" || payload.Stdout != "local-out" || payload.ExitCode != 0 {
		t.Fatalf("unexpected result payload: %#v", payload)
	}
}

func TestRuntimeRoutesKeyboardInteractivePortForwardAndShutdown(t *testing.T) {
	sftp := &stubSFTPService{}
	containers := &stubContainersService{}
	forwarding := &stubForwardingService{respondErr: errors.New("not a forwarding endpoint")}
	ssmForwarding := &stubSSMForwardingService{}
	aws := &stubAWSManager{}
	runtime := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		&stubSSHManager{},
		&stubMoshManager{},
		aws,
		&stubLocalManager{},
		&stubSerialManager{},
		sftp,
		containers,
		forwarding,
		ssmForwarding,
		nil,
		nil,
	)

	if err := runtime.RespondKeyboardInteractive("", "containers:endpoint", coretypes.KeyboardInteractiveRespondPayload{
		ChallengeID: "challenge-1",
		Responses:   []string{"secret"},
	}); err != nil {
		t.Fatalf("containers keyboard-interactive error = %v", err)
	}
	if !containers.responded {
		t.Fatal("expected containers keyboard-interactive to be used")
	}

	if err := runtime.RespondKeyboardInteractive("", "sftp:endpoint", coretypes.KeyboardInteractiveRespondPayload{
		ChallengeID: "challenge-2",
		Responses:   []string{"123456"},
	}); err != nil {
		t.Fatalf("sftp keyboard-interactive error = %v", err)
	}
	if !forwarding.responded || !sftp.responded {
		t.Fatalf("expected forwarding fallback then sftp response, got forwarding=%v sftp=%v", forwarding.responded, sftp.responded)
	}

	// 사용자가 카드를 닫으면 답이 아니라 취소가 간다. 라우팅은 응답과 같은 규칙이다.
	//
	// 이것이 없으면 화면에서만 카드가 사라지고 코어는 예산이 다 될 때까지 기다린다 — 진행 카드가
	// "연결 중…" 에 앉은 채 남고, tailnet 을 경유하면 그 노드의 리스까지 붙잡는다.
	if err := runtime.RespondKeyboardInteractive("", "containers:endpoint", coretypes.KeyboardInteractiveRespondPayload{
		ChallengeID: "challenge-1",
		Cancelled:   true,
	}); err != nil {
		t.Fatalf("containers keyboard-interactive cancel error = %v", err)
	}
	if !containers.cancelled {
		t.Fatal("닫기가 컨테이너 쪽 물음을 접지 않았다")
	}

	forwarding.cancelErr = errors.New("not a forwarding endpoint")
	if err := runtime.RespondKeyboardInteractive("", "sftp:endpoint", coretypes.KeyboardInteractiveRespondPayload{
		ChallengeID: "challenge-2",
		Cancelled:   true,
	}); err != nil {
		t.Fatalf("sftp keyboard-interactive cancel error = %v", err)
	}
	if !forwarding.cancelled || !sftp.cancelled {
		t.Fatalf("expected forwarding fallback then sftp cancel, got forwarding=%v sftp=%v", forwarding.cancelled, sftp.cancelled)
	}

	if err := runtime.StartPortForward("rule-1", "req-1", coretypes.PortForwardStartPayload{
		SourceEndpointID: "containers:endpoint",
	}); err != nil {
		t.Fatalf("StartPortForward() error = %v", err)
	}
	if containers.takeClientCalled != "containers:endpoint" || !forwarding.startedWith {
		t.Fatalf("expected StartWithClient path, got containers=%#v forwarding=%#v", containers, forwarding)
	}

	runtime.Shutdown()
	if aws.shutdownCall != 1 || sftp.shutdownCall != 1 || containers.shutdownCall != 1 || forwarding.shutdownCall != 1 || ssmForwarding.shutdownCall != 1 {
		t.Fatalf("expected shutdown on all services, got aws=%d sftp=%d containers=%d forwarding=%d ssm=%d", aws.shutdownCall, sftp.shutdownCall, containers.shutdownCall, forwarding.shutdownCall, ssmForwarding.shutdownCall)
	}
}

func TestPrepareAutocompleteInstallsShellIntegrationOnce(t *testing.T) {
	localManager := &stubLocalManager{hasSession: true}
	var capabilities int
	runtime := newRuntimeWithDeps(
		func(event coretypes.Event) {
			if event.Type == coretypes.EventTerminalAutocompleteCapability {
				capabilities++
			}
		},
		func(coretypes.StreamFrame, []byte) {},
		&stubSSHManager{},
		&stubMoshManager{},
		&stubAWSManager{},
		localManager,
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.PrepareAutocomplete("session-local", "req-1"); err != nil {
		t.Fatalf("PrepareAutocomplete() error = %v", err)
	}
	// A refresh must not re-inject the hooks (they persist for the session).
	if err := runtime.RefreshAutocomplete("session-local", "req-2"); err != nil {
		t.Fatalf("RefreshAutocomplete() error = %v", err)
	}

	if localManager.installShellCount != 1 {
		t.Fatalf("expected shell integration installed exactly once, got %d", localManager.installShellCount)
	}
	if capabilities == 0 {
		t.Fatal("expected at least one capability event for the renderer to gate on")
	}
}

func TestInstallShellIntegrationRollsBackMarkerOnSSHError(t *testing.T) {
	installErr := errors.New("write failed")
	sshManager := &stubSSHManager{hasSession: true, installErr: installErr}
	runtime := newRuntimeWithDeps(
		func(coretypes.Event) {},
		func(coretypes.StreamFrame, []byte) {},
		sshManager,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.InstallShellIntegration("session-ssh"); !errors.Is(err, installErr) {
		t.Fatalf("expected install error, got %v", err)
	}
	sshManager.installErr = nil
	if err := runtime.InstallShellIntegration("session-ssh"); err != nil {
		t.Fatalf("expected retry to succeed, got %v", err)
	}
	if sshManager.installCount != 2 {
		t.Fatalf("expected failed install to roll back marker and retry, got %d calls", sshManager.installCount)
	}
}

// A completion command exiting non-zero must NOT surface as a session error
// (that would tear down the terminal). RunCompletionQuery must instead always
// emit a (possibly empty) result event and never return an error.
func TestRunCompletionQueryNeverEmitsSessionError(t *testing.T) {
	sshManager := &stubSSHManager{
		hasSession:    true,
		completionErr: errors.New("Process exited with status 1"),
	}
	var results, errorsEmitted int
	runtime := newRuntimeWithDeps(
		func(event coretypes.Event) {
			switch event.Type {
			case coretypes.EventTerminalCompletionResult:
				results++
			case coretypes.EventError:
				errorsEmitted++
			}
		},
		func(coretypes.StreamFrame, []byte) {},
		sshManager,
		&stubMoshManager{},
		&stubAWSManager{},
		&stubLocalManager{},
		&stubSerialManager{},
		&stubSFTPService{},
		&stubContainersService{},
		&stubForwardingService{},
		&stubSSMForwardingService{},
		nil,
		nil,
	)

	if err := runtime.RunCompletionQuery("session-ssh", "req-1", "docker ps", false, false); err != nil {
		t.Fatalf("RunCompletionQuery() must swallow completion failures, got %v", err)
	}
	if errorsEmitted != 0 {
		t.Fatalf("expected no session error events, got %d", errorsEmitted)
	}
	if results != 1 {
		t.Fatalf("expected exactly one completion result event, got %d", results)
	}
}

// "the round trip failed" and "the command printed nothing" used to arrive as the
// same empty payload, so a timed-out `docker ps` rendered as an empty container
// list instead of a failure the panel could back off from.
func TestRunCompletionQueryReportsFailureSeparatelyFromEmptyOutput(t *testing.T) {
	cases := []struct {
		name       string
		out        string
		err        error
		wantFailed bool
	}{
		{name: "timeout with no output", err: errors.New("completion command timed out after 30s"), wantFailed: true},
		{name: "ran and printed nothing", wantFailed: false},
		{name: "printed something then exited non-zero", out: "partial\n", err: errors.New("exit status 1"), wantFailed: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			sshManager := &stubSSHManager{
				hasSession:    true,
				completionOut: testCase.out,
				completionErr: testCase.err,
			}
			var payload coretypes.TerminalCompletionResultPayload
			var seen int
			runtime := newRuntimeWithDeps(
				func(event coretypes.Event) {
					if event.Type != coretypes.EventTerminalCompletionResult {
						return
					}
					seen++
					payload, _ = event.Payload.(coretypes.TerminalCompletionResultPayload)
				},
				func(coretypes.StreamFrame, []byte) {},
				sshManager,
				&stubMoshManager{},
				&stubAWSManager{},
				&stubLocalManager{},
				&stubSerialManager{},
				&stubSFTPService{},
				&stubContainersService{},
				&stubForwardingService{},
				&stubSSMForwardingService{},
				nil,
				nil,
			)

			if err := runtime.RunCompletionQuery("session-ssh", "req-1", "docker ps -a", true, false); err != nil {
				t.Fatalf("RunCompletionQuery() must swallow completion failures, got %v", err)
			}
			if seen != 1 {
				t.Fatalf("expected exactly one result event, got %d", seen)
			}
			if payload.Failed != testCase.wantFailed {
				t.Fatalf("Failed = %v, want %v", payload.Failed, testCase.wantFailed)
			}
			if payload.Stdout != testCase.out {
				t.Fatalf("Stdout = %q, want %q", payload.Stdout, testCase.out)
			}
		})
	}
}

// 백그라운드 레인은 예산이 더 크다 — `docker stats --no-stream` 과 `docker system df` 는 큰
// 호스트에서 대화형 예산(8초)을 정직하게 넘긴다.
func TestBackgroundCompletionGetsALargerBudget(t *testing.T) {
	if autocomplete.CompletionTimeoutFor(true) <= autocomplete.CompletionTimeoutFor(false) {
		t.Fatalf(
			"background budget %s must exceed the interactive budget %s",
			autocomplete.CompletionTimeoutFor(true),
			autocomplete.CompletionTimeoutFor(false),
		)
	}
}

// 취소 훅. 라우터가 정지·종료를 배차하기 전에 부르는 것으로, 스텁에서는 호출만 기록한다.
func (stub *stubSSHManager) CancelInFlight(sessionID string) {
	stub.cancelledInFlight = append(stub.cancelledInFlight, sessionID)
}

func (stub *stubSFTPService) CancelInFlight(endpointID string) {
	stub.cancelledInFlight = append(stub.cancelledInFlight, endpointID)
}

func (stub *stubContainersService) CancelInFlight(endpointID string) {
	stub.cancelledInFlight = append(stub.cancelledInFlight, endpointID)
}

func (stub *stubForwardingService) CancelInFlight(ruleID string) {
	stub.cancelledInFlight = append(stub.cancelledInFlight, ruleID)
}

// 연결 중 신뢰 질의 창구 주입. 스텁은 받아 두기만 한다(런타임 배선 확인용).
func (stub *stubSFTPService) SetHostKeyTrustPrompt(
	prompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc,
) {
	stub.hostKeyTrustPrompt = prompt
}

func (stub *stubContainersService) SetHostKeyTrustPrompt(
	prompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc,
) {
	stub.hostKeyTrustPrompt = prompt
}

func (stub *stubForwardingService) SetHostKeyTrustPrompt(
	prompt func(ctx context.Context, correlation hostkeytrust.Correlation) sshconn.HostKeyTrustFunc,
) {
	stub.hostKeyTrustPrompt = prompt
}
