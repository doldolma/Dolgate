package tmuxsession

import (
	"bytes"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"dolssh/services/ssh-core/internal/autocomplete"
	"dolssh/services/ssh-core/internal/shellintegration"
	"dolssh/services/ssh-core/internal/sshcmd"
	"dolssh/services/ssh-core/internal/sshconn"
	"dolssh/services/ssh-core/internal/sshdial"
	"dolssh/services/ssh-core/internal/sshsession"
	"dolssh/services/ssh-core/pkg/coretypes"

	"golang.org/x/crypto/ssh"
)

// EventEmitter / StreamEmitter 는 sshsession 과 동일한 시그니처다.
// coretypes.Event 는 protocol.Event 와 동일 타입(alias)이라 runtime 의 emit 콜백을 그대로 받는다.
// 마커가 끝내 오지 않는 셸에서 붙잡고 있던 pane 출력을 놓아주기까지의 시간.
const shellIntegrationFlushDelay = 1500 * time.Millisecond

type EventEmitter func(coretypes.Event)
type StreamEmitter func(coretypes.StreamFrame, []byte)

const sessionPrefix = "tmux:"

// Manager 는 하나의 tmux -CC control 채널 위에 여러 pane 을 가상 sessionId 로 노출한다.
// 가상 sessionId 체계: "tmux:<controlSessionId>:<paneNumber>" (paneNumber 는 tmux pane id "%N" 의 N).
type Manager struct {
	emit       EventEmitter
	emitStream StreamEmitter
	config     sshsession.ManagerConfig
	// dialer 는 연결을 여는 공통 경로다(internal/sshdial).
	//
	// 이것을 쓰면서 tmux 도 대화형 인증을 받는다 — 예전에는 그 자리에서 "not supported" 로
	// 끊어서, OTP 를 요구하는 호스트에는 tmux 로 붙을 수 없었다. 호스트 키 신뢰 질의·서버
	// 배너·취소 가능한 ctx 도 함께 온다.
	dialer *sshdial.Dialer

	// paneRestoreStates·paneScreens 는 재연결 복원의 조회 자리다(테스트가 tmux 없이 갈아끼운다).
	paneRestoreStates func(handle *controlHandle) []paneRestoreState
	paneScreens       func(handle *controlHandle, state paneRestoreState) paneRestoreScreens
	// restoreSettle 는 refresh-client 가 pane 크기에 반영될 때까지 두는 틈이다(0 이면 paneRestoreSettle).
	// 복원과 레이아웃 재질의가 같은 틈을 쓴다. 테스트가 짧게 갈아끼운다.
	restoreSettle time.Duration
	// redrawQuiet 은 흐름 제어로 멈췄던 창을 다시 그리기 전에 기다리는 잠잠함이다(0 이면 paneRedrawQuiet).
	redrawQuiet time.Duration

	// panePrompt 는 pane 앞에 무엇이 있는지 tmux 에게 묻는 함수다. nil 이면 실제 조회
	// (queryPaneState)를 쓴다 — 테스트가 tmux 서버 없이 판정 분기를 돌리기 위한 자리다.
	panePrompt func(client *ssh.Client, paneID string) paneState

	mu       sync.RWMutex
	controls map[string]*controlHandle // controlSessionID -> handle
}

// paneStateOf 는 pane 앞에 무엇이 있는지 묻는다(테스트가 갈아끼운 조회를 존중).
func (m *Manager) paneStateOf(handle *controlHandle, paneID string) paneState {
	if m.panePrompt != nil {
		return m.panePrompt(handle.client, paneID)
	}
	return queryPaneState(handle.client, paneID, handle.version)
}

type controlHandle struct {
	id      string
	client  *ssh.Client
	session *ssh.Session
	stdin   io.WriteCloser
	stdinMu sync.Mutex
	parser  ControlParser
	// version 은 원격 tmux 버전(major.minor)이다. 입력 인코딩(-H vs -l+키이름)과
	// refresh-client 인자 방언(콤마 vs WxH)을 버전별로 분기하는 데 쓴다. known=false
	// (버전 미상)면 안전 기본=최신 가정(현행 control mode 경로: -H + 콤마).
	version tmuxVersion
	// %begin~%end 블록(명령 응답) 수집 상태. list-windows 응답에서 layout을 추출한다.
	collecting bool
	collected  []string
	// sawControl: control 프로토콜(% notification)이 한 번이라도 시작됐는지. 시작 전에
	// 채널이 닫히면 원격에 tmux 가 없거나(-CC 미지원/명령 없음) 시작 실패로 보고 탭을
	// 조용히 닫는 대신 에러로 표시한다. earlyOutput: 그때 셸이 내놓은 텍스트(예:
	// "tmux: command not found")를 모아 에러 메시지에 싣는다. (둘 다 stream 고루틴
	// 단독 접근 → 락 불필요.)
	sawControl  bool
	earlyOutput []byte
	// attachError 는 세션에 붙기 전에 tmux 가 명령을 거절하며 남긴 말이다("duplicate session: work",
	// "can't find session: work"). 바로 뒤에 %exit 가 와서, 버리면 이유 없이 탭만 사라진다.
	// (stream 고루틴 단독 접근.)
	attachError string
	// 현재 attach 된 tmux 세션명(%session-changed 로 갱신). layout-change payload 에 실어
	// renderer 가 세션 그룹 푸터를 호스트명 대신 세션명으로 그리게 한다(이벤트 순서 무관).
	sessionName string
	// reattachRestore 는 재연결 복원을 연결당 1회로 묶는다(렌더러는 pane 마다 리사이즈를 보낸다).
	reattachRestore sync.Once
	// installPending 은 init 을 타이핑했고 133;A 로 확인을 기다리는 pane 들이다(handshakesMu).
	installPending map[string]bool
	closed         chan struct{}
	closer         sync.Once
	// pane(%N)별 OSC 133 핸드셰이크. 셸 통합 init 을 pane 에 주입할 때 그 에코를 마커
	// 도착 전까지 숨긴다(sshsession 과 동일 패턴, pane 단위). nil/미armed 면 pass-through.
	handshakes map[string]*autocomplete.Handshake
	// pane(%N)별 셸 통합 주입 완료 플래그. renderer 는 윈도우 전환(=pane remount)마다
	// InstallShellIntegration 을 다시 호출하므로, 이미 주입한 pane 은 건너뛰어 init
	// 스크립트가 재주입되며 프롬프트가 중복 출력되는 것을 막는다.
	//
	// reconnect 는 새 controlHandle 이라 이 맵도 비어 있어 다시 설치를 **시도**한다. 그
	// 시도가 무조건 쓰기였던 동안, vi 로 편집하다 재연결하면 프로브가 편집 중인 파일에
	// 들어갔다 — 지금은 InstallShellIntegration 이 tmux 에 pane 상태를 먼저 묻는다.
	integrated map[string]bool
	// pane(%N)별 서브셸 재주입 게이트. 사용자가 pane 안에서 서브셸(sudo su·docker exec …)로
	// 들어가면 그 셸에는 훅이 없다 — 새 프롬프트가 안착하면 다시 심는다. nil/미armed 면 no-op.
	reinjectGates map[string]*autocomplete.PromptSettleGate
	shellProbes   map[string]*autocomplete.ShellProbe
	handshakesMu  sync.Mutex

	completionPoolMu sync.Mutex
	completionPool   *sshcmd.WorkerPool

	// sudo 는 세션 패널이 도커를 읽으려는데 소켓 권한이 없고 `sudo -n` 도 막혔을 때만 쓴다.
	// sshsession 의 sessionHandle 과 같은 규칙이다 — 비밀번호로 붙은 연결에서만 채우고,
	// stdin 으로만 흘리고(sshcmd.BuildSudoCommand), 한 번 거절당하면 이 연결에서는 다시
	// 내밀지 않는다(틀린 sudo 시도는 pam_faillock 카운터를 올린다).
	sudo sshcmd.SudoMemory

	// 흐름 제어(PaneFlowControls)로 한 번이라도 멈춘 창의 다시 그리기 상태다(scheduleQuietRedraw).
	flowMu  sync.Mutex
	redraws map[string]*paneRedraw
}

// paneRedraw 는 흐름 제어로 멈췄던 창을 다시 그리는 일의 상태다(controlHandle.flowMu).
type paneRedraw struct {
	paused     bool      // pause 를 보냈고 아직 %continue 가 오지 않았다
	stale      bool      // 멈춘 동안 건너뛴 출력이 있을 수 있다 — 잠잠해지면 다시 그린다
	drawing    bool      // 화면을 떠 와 그리는 중이다
	dirty      bool      // 그리는 동안 출력이 왔다(떠 온 화면과 앞뒤가 엇갈렸을 수 있다)
	lastOutput time.Time // 이 창의 마지막 %output 이 온 때
	timer      *time.Timer
}

func (h *controlHandle) redrawLocked(paneID string) *paneRedraw {
	if h.redraws == nil {
		h.redraws = make(map[string]*paneRedraw)
	}
	state := h.redraws[paneID]
	if state == nil {
		state = &paneRedraw{}
		h.redraws[paneID] = state
	}
	return state
}

func (h *controlHandle) markFlowPaused(paneID string) {
	h.flowMu.Lock()
	defer h.flowMu.Unlock()
	state := h.redrawLocked(paneID)
	state.paused = true
	state.stale = true
}

// takeFlowPaused 는 우리가 멈춰 둔 창이었는지 보고 그 표시를 지운다.
func (h *controlHandle) takeFlowPaused(paneID string) bool {
	h.flowMu.Lock()
	defer h.flowMu.Unlock()
	state := h.redraws[paneID]
	if state == nil || !state.paused {
		return false
	}
	state.paused = false
	return true
}

// notePaneOutput 은 창에 출력이 온 때를 적는다. 멈춘 적 없는 창은 아무것도 하지 않는다.
func (h *controlHandle) notePaneOutput(paneID string) {
	h.flowMu.Lock()
	defer h.flowMu.Unlock()
	state := h.redraws[paneID]
	if state == nil {
		return
	}
	state.lastOutput = time.Now()
	if state.drawing {
		state.dirty = true
	}
}

// integrationDone 는 이 pane 에 이미 주입했는지만 읽는다(표시하지 않는다). 설치를 뒤로
// 미룰 수 있게 된 뒤로는 "확인만" 과 "차지하기" 를 나눠야 한다 — 미루는 경로는 플래그를
// 쓰지 않고 두어, 프롬프트가 끝내 안 와도 다음 호출(윈도우 전환 등)이 다시 시도한다.
func (h *controlHandle) integrationDone(paneID string) bool {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	return h.integrated[paneID]
}

// setInstallPending 은 "이 pane 에 init 을 타이핑했다, 133;A 가 오면 표식을 남겨라" 를 켠다.
func (h *controlHandle) setInstallPending(paneID string) {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if h.installPending == nil {
		h.installPending = make(map[string]bool)
	}
	h.installPending[paneID] = true
}

// takeInstallPending 은 대기 중인 pane 의 출력에 133;A 가 있으면 대기를 끄고 true 를 돌려준다.
// 마커가 왔다는 것 자체가 "훅이 있다" 는 증명이라 언제 오든 상관없다.
func (h *controlHandle) takeInstallPending(paneID string, data []byte) bool {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if !h.installPending[paneID] || !bytes.Contains(data, []byte(autocomplete.PromptStartMarker)) {
		return false
	}
	delete(h.installPending, paneID)
	return true
}

// alive 는 control 채널이 아직 살아 있는지다. 게이트는 무장 후 수십 초 뒤에 터질 수 있어,
// 그때 세션이 남아 있는지 확인할 수단이 필요하다.
func (h *controlHandle) alive() bool {
	select {
	case <-h.closed:
		return false
	default:
		return true
	}
}

// setSessionName·currentSessionName 은 attach 된 tmux 세션명을 잠금으로 주고받는다.
//
// 이름은 stream 고루틴이 %session-changed 로 쓰는데 복원은 별 고루틴에서 읽는다(어느 세션의
// pane 을 되돌릴지 정하려고). 잠금 없이는 데이터 경쟁이다.
func (h *controlHandle) setSessionName(name string) {
	h.handshakesMu.Lock()
	h.sessionName = name
	h.handshakesMu.Unlock()
}

func (h *controlHandle) currentSessionName() string {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	return h.sessionName
}

// markIntegrated 는 pane 에 셸 통합 주입을 1회로 제한한다. 아직 주입 안 했으면
// 표시하고 true, 이미 했으면 false 를 돌려준다(재주입=프롬프트 중복 방지).
func (h *controlHandle) markIntegrated(paneID string) bool {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if h.integrated[paneID] {
		return false
	}
	if h.integrated == nil {
		h.integrated = make(map[string]bool)
	}
	h.integrated[paneID] = true
	return true
}

// armPaneHandshake 는 pane 의 핸드셰이크를 만들고 arm 한다(이후 출력은 OSC 133;A 마커
// 전까지 숨겨진다). init 주입 직전에 호출한다.
func (h *controlHandle) armPaneHandshake(paneID string, commands []string) {
	h.handshakesMu.Lock()
	if h.handshakes == nil {
		h.handshakes = make(map[string]*autocomplete.Handshake)
	}
	hs := h.handshakes[paneID]
	if hs == nil {
		hs = &autocomplete.Handshake{}
		h.handshakes[paneID] = hs
	}
	h.handshakesMu.Unlock()
	// 걷어낼 echo 는 지금 보내는 조각들이다.
	hs.ArmForCommand(false, commands...)
}

// filterPaneOutput 는 pane 출력에 핸드셰이크 필터를 적용한다(없으면 그대로 통과). 두 번째
// 값은 이 조각으로 OSC 133;A 핸드셰이크가 **끝났는지**다 — 주입이 실제로 성공한 순간이다.
func (h *controlHandle) filterPaneOutput(paneID string, data []byte) ([]byte, bool) {
	h.handshakesMu.Lock()
	hs := h.handshakes[paneID]
	h.handshakesMu.Unlock()
	if hs == nil {
		return data, false
	}
	return hs.FilterWithStatus(data)
}

// paneReinjectGate 는 pane 의 재주입 게이트를 돌려준다(없으면 만든다).
func (h *controlHandle) paneReinjectGate(paneID string) *autocomplete.PromptSettleGate {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if h.reinjectGates == nil {
		h.reinjectGates = make(map[string]*autocomplete.PromptSettleGate)
	}
	gate := h.reinjectGates[paneID]
	if gate == nil {
		gate = autocomplete.NewPromptSettleGate(0, 0)
		h.reinjectGates[paneID] = gate
	}
	return gate
}

// paneShellProbe 는 pane 의 "누구냐" 대기자를 돌려준다(없으면 만든다).
func (h *controlHandle) paneShellProbe(paneID string) *autocomplete.ShellProbe {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if h.shellProbes == nil {
		h.shellProbes = make(map[string]*autocomplete.ShellProbe)
	}
	probe := h.shellProbes[paneID]
	if probe == nil {
		probe = &autocomplete.ShellProbe{}
		h.shellProbes[paneID] = probe
	}
	return probe
}

// observePaneOutput 는 재주입 대기 중인 pane 에 원본 출력을 흘려 프롬프트 안착을 보게 한다.
// 대기 중이 아니면 no-op 이다(필터 **전** 에 봐야 원본 프롬프트를 본다).
func (h *controlHandle) observePaneOutput(paneID string, data []byte) {
	h.handshakesMu.Lock()
	gate := h.reinjectGates[paneID]
	probe := h.shellProbes[paneID]
	h.handshakesMu.Unlock()
	if gate != nil {
		gate.Observe(data)
	}
	// 셸 프로브의 답도 필터 전에 본다 — 필터는 이 답을 앵커로 삼아 버퍼를 버린다.
	if probe != nil {
		probe.Observe(data)
	}
}

// stopPaneIdleFlush 는 pane 핸드셰이크들의 유휴 방출 타이머를 멈춘다(control 세션 종료).
func (h *controlHandle) stopPaneIdleFlush() {
	h.handshakesMu.Lock()
	handshakes := make([]*autocomplete.Handshake, 0, len(h.handshakes))
	for _, hs := range h.handshakes {
		handshakes = append(handshakes, hs)
	}
	h.handshakesMu.Unlock()
	for _, hs := range handshakes {
		hs.StopIdleFlush()
	}
}

// paneHandshake 는 pane 의 핸드셰이크를 반환한다(없으면 nil).
func (h *controlHandle) paneHandshake(paneID string) *autocomplete.Handshake {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	return h.handshakes[paneID]
}

func (h *controlHandle) ensurePaneHandshake(paneID string) *autocomplete.Handshake {
	h.handshakesMu.Lock()
	defer h.handshakesMu.Unlock()
	if h.handshakes == nil {
		h.handshakes = make(map[string]*autocomplete.Handshake)
	}
	hs := h.handshakes[paneID]
	if hs == nil {
		hs = &autocomplete.Handshake{}
		h.handshakes[paneID] = hs
	}
	return hs
}

// tmux -CC는 초기/단순 상태에서 %layout-change를 보내지 않으므로(window-add + output만),
// 연결·window 추가 시 이 명령으로 각 window의 layout을 직접 쿼리해 layout 이벤트를 합성한다.
// window_name 은 공백을 포함할 수 있고 window_visible_layout 은 공백이 없으므로,
// 응답 파싱은 앞 3토큰(id/index/active)과 마지막 토큰(layout)을 고정으로 떼고
// 가운데를 name 으로 본다(parseListWindowsLine).
const listWindowsCommand = "list-windows -F \"#{window_id} #{window_index} #{window_active} #{window_name} #{window_visible_layout}\"\n"

// listWindowsLayoutRefreshCommand 는 리사이즈 뒤 **모든 창의 레이아웃만** 다시 묻는다.
//
// tmux 는 클라이언트 크기가 바뀌면 세션의 모든 창을 다시 재지만 `%layout-change` 는 **활성 창에만**
// 보낸다. 그래서 비활성 창의 칸 수는 attach 때 합성한 값(세션 생성 크기)으로 굳어 있고, 사용자가 그
// 창으로 전환하는 순간 렌더러가 그 낡은 칸 수로 xterm 을 만들어, 정착된 크기로 떠 온 복원 바이트를
// 어긋난 격자에 그린다. 실기기 증상: 처음 뜬 창은 멀쩡한데 전환한 창의 vi 만 깨지고(htop 은 스스로
// 다시 그려 멀쩡), pane 크기를 건드리면 돌아온다(WINCH 로 vi 가 다시 그림). E2E 로 재현: 전환 직후
// vi xterm 100x50 vs tmux pane 81x59.
//
// 활성 열은 `0` 으로 **고정**한다. 이 질의는 tmux 가 보내 주지 않는 `%layout-change` 의 대용이라 그것과
// 같이 격자만 갱신하고 활성 창은 건드리지 않아야 한다 — tmux 값을 보내면, 사용자가 방금 고른 창을 tmux 가
// 아직 반영하기 전에 떠 온 응답이 그 선택을 되돌려 놓는다. 활성 창 전환은 사용자 선택과 tmux 자체
// 이벤트(창 추가 때의 list-windows 포함)가 맡는다.
const listWindowsLayoutRefreshCommand = "list-windows -F \"#{window_id} #{window_index} 0 #{window_name} #{window_visible_layout}\"\n"
const defaultControlCommand = "if tmux list-sessions >/dev/null 2>&1; then exec tmux -CC attach; else exec tmux -CC new-session -A -s dolgate; fi"

// SetTailnetDial 은 tailnet 경로를 raw dialer 로 바꾸는 함수를 주입한다.
//
// 생성자에서 못 받는 이유: 이 매니저는 테스트가 직접 부르는 런타임 생성자 안에서 만들어지고,
// tailnet 레지스트리는 그 뒤에 붙는다. 그 생성자의 시그니처를 늘리지 않기로 했으므로 세터를
// 쓴다. 다른 서비스들(sftp·containers·forwarding)과 같은 방식이다.
func (m *Manager) SetTailnetDial(resolve sshconn.TailnetDialResolver) {
	m.mu.Lock()
	m.config.TailnetDial = resolve
	m.mu.Unlock()
	// 실제로 dial 하는 것은 dialer 다. 여기만 세우면 tailnet 경로가 반영되지 않는다.
	m.dialer.SetTailnetDial(resolve)
}

func NewManager(emit EventEmitter, stream StreamEmitter) *Manager {
	return NewManagerWithConfig(emit, stream, sshsession.ManagerConfig{})
}

// NewManagerWithConfig 는 keepalive 등 설정을 받아 Manager 를 만든다. 0 값 필드는
// SSH 세션(sshsession)과 동일한 기본값으로 채워, tmux control 채널도 같은 cadence
// (30s probe, 연속 3회 실패)로 죽은 소켓을 감지한다.
func NewManagerWithConfig(emit EventEmitter, stream StreamEmitter, config sshsession.ManagerConfig) *Manager {
	if config.TCPDialTimeout == 0 {
		config.TCPDialTimeout = 10 * time.Second
	}
	if config.TCPKeepAliveInterval == 0 {
		config.TCPKeepAliveInterval = 30 * time.Second
	}
	if config.SSHKeepAliveInterval == 0 {
		config.SSHKeepAliveInterval = 10 * time.Second
	}
	if config.SSHKeepAliveMaxFailures <= 0 {
		config.SSHKeepAliveMaxFailures = 3
	}
	if config.OpenTimeout <= 0 {
		config.OpenTimeout = sshconn.OpenTimeout
	}
	if config.SSHKeepAliveProbeTimeout == 0 {
		config.SSHKeepAliveProbeTimeout = 10 * time.Second
	}
	return &Manager{
		emit:       emit,
		emitStream: stream,
		config:     config,
		dialer:     resolveDialer(emit, config),
		controls:   make(map[string]*controlHandle),
	}
}

// resolveDialer 는 쓸 연결 경로를 고른다(sshsession 과 같은 규칙).
func resolveDialer(emit EventEmitter, config sshsession.ManagerConfig) *sshdial.Dialer {
	if config.Dialer != nil {
		return config.Dialer
	}
	dialer := sshdial.New(emit)
	dialer.SetTailnetDial(config.TailnetDial)
	dialer.SetHostKeyTrustPrompt(config.HostKeyTrustPrompt)
	dialer.SetTimeouts(config.TCPDialTimeout, config.TCPKeepAliveInterval)
	return dialer
}

// paneSessionID 는 control 세션과 tmux pane id("%N")로 가상 sessionId 를 만든다.
func paneSessionID(controlID, paneID string) string {
	return sessionPrefix + controlID + ":" + strings.TrimPrefix(paneID, "%")
}

// parsePaneSessionID 는 가상 sessionId 에서 (controlID, paneID "%N") 를 복원한다.
func parsePaneSessionID(sessionID string) (controlID, paneID string, ok bool) {
	if !strings.HasPrefix(sessionID, sessionPrefix) {
		return "", "", false
	}
	rest := sessionID[len(sessionPrefix):]
	idx := strings.LastIndexByte(rest, ':')
	if idx < 0 {
		return "", "", false
	}
	return rest[:idx], "%" + rest[idx+1:], true
}

// Connect 는 tmux -CC control 채널을 연다. sessionID 는 control 세션 id 다.
func (m *Manager) Connect(sessionID, requestID string, payload coretypes.ConnectPayload) error {
	// 붙는 동안 탭을 닫으면 이 ctx 가 취소돼 dial·핸드셰이크가 즉시 끝난다.
	ctx, release := m.dialer.Begin(sessionID)
	defer release()

	// 연결 조립은 sshdial 한 곳에 있다(터미널 세션·mosh 와 같은 것) — tailnet 경로, 홉 진행 보고,
	// 호스트 키 신뢰 질의, 서버 배너, 대화형 인증이 모두 거기서 붙는다.
	client, _, err := m.dialer.Dial(ctx, sshdial.Request{
		SessionID: sessionID,
		RequestID: requestID,
		Payload:   payload,
	})
	if err != nil {
		return err
	}

	// 터미널 세션과 같다 — 답하지 않는 서버에 끝없이 매달리지 않고, 여는 사이 탭을 닫으면 연결까지 닫는다.
	opening := sshconn.WatchOpening(ctx, client, m.config.OpenTimeout)
	session, stdin, stdout, err := openControl(client, payload)
	if err := opening.Finish(err); err != nil {
		_ = client.Close()
		return err
	}

	// 입력 인코더/리사이즈 방언이 쓸 tmux 버전. 렌더러가 알려주면(일반 경로: SSH 접속 후
	// 감지된 버전을 전달) 그대로 쓰고, 모르면(예: 홈 화면에서 호스트 우클릭 'tmux로 연결'
	// — 사전 접속/감지가 없어 미상) control 세션의 SSH 클라이언트로 직접 tmux 버전을 조회해
	// 채운다. 이래야 그 진입점에서도 구버전(2.6 등)에 맞는 인코딩(-l)이 적용된다.
	ver := parseTmuxVersion(payload.TmuxVersion)
	if !ver.known {
		if out, _, e := sshcmd.RunWithTimeout(client, sshsession.TmuxDetectCommand, 3*time.Second); e == nil {
			if probed := parseTmuxVersion(sshsession.ParseTmuxDetect(string(out)).Version); probed.known {
				ver = probed
				debugTmux("tmux control %s: 버전 미상 → tmux -V 조회 결과 %d.%d (patch %d)", sessionID, ver.major, ver.minor, ver.patch)
			}
		}
	}
	handle := &controlHandle{
		id:      sessionID,
		client:  client,
		session: session,
		stdin:   stdin,
		closed:  make(chan struct{}),
		version: ver,
	}
	// 도커 조회가 sudo 를 요구하는 호스트에서 되물릴 값. SSH 세션과 같은 조건으로만 남는다.
	handle.sudo.SetLogin(payload.AuthType, payload.Password)
	m.mu.Lock()
	m.controls[sessionID] = handle
	m.mu.Unlock()

	m.emit(coretypes.Event{
		Type:      coretypes.EventConnected,
		RequestID: requestID,
		SessionID: sessionID,
		Payload:   coretypes.StatusPayload{Status: "connected"},
	})
	go m.stream(handle, stdout)
	if m.config.SSHKeepAliveInterval > 0 {
		// control 채널에도 app-level keepalive 를 돌려 죽은 소켓을 커널 TCP 타임아웃
		// (~100-300s)보다 빨리(~30-90s) 감지한다. 연속 실패 시 reason="keepalive" 로
		// 닫혀 renderer 가 tmux 그룹을 자동 재연결한다(SSH 세션과 동일).
		go m.keepAlive(handle)
	}
	// 초기 layout을 직접 쿼리한다(아래 %begin~%end 응답에서 layout 이벤트 합성).
	_ = handle.writeStdin(listWindowsCommand)
	// 원격 tmux 세션 목록도 1회 조회해 emit(푸터 세션 메뉴 초기 채움). 보조 exec 채널.
	go m.emitSessions(handle)
	return nil
}

// openControl 은 로그인한 연결 위에서 tmux control mode 를 시작한다. 실패하면 부른 쪽이 연결을 닫는다.
func openControl(client *ssh.Client, payload coretypes.ConnectPayload) (*ssh.Session, io.WriteCloser, io.Reader, error) {
	session, err := client.NewSession()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("session creation failed: %w", err)
	}
	stdin, err := session.StdinPipe()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("stdin pipe failed: %w", err)
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("stdout pipe failed: %w", err)
	}

	cols, rows := payload.Cols, payload.Rows
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}
	if err := session.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		return nil, nil, nil, fmt.Errorf("pty request failed: %w", err)
	}

	command := payload.Command
	if command == "" {
		// 기존 세션이 있으면 그것(가장 최근)에 attach 하고, 없을 때만 'dolgate'를 만든다.
		// 고정 이름으로만 attach 하면 사용자가 rename-session(Ctrl-b $) 으로 이름을 바꿨을 때
		// 재접속 시 옛 이름을 못 찾아 중복 세션이 생긴다. attach 우선이면 이름이 바뀌어도 잇는다.
		// control-mode attach 실패는 "%exit"를 stdout에 남길 수 있어, 세션이 없는 첫 연결에서
		// 탭이 정상 종료처럼 닫힌다. control mode 진입 전 일반 tmux 명령으로 세션 존재만 확인한다.
		command = defaultControlCommand
	}
	if err := session.Start(command); err != nil {
		return nil, nil, nil, fmt.Errorf("tmux start failed: %w", err)
	}
	return session, stdin, stdout, nil
}

func (m *Manager) stream(handle *controlHandle, reader io.Reader) {
	buffer := make([]byte, 4096)
	for {
		n, err := reader.Read(buffer)
		if n > 0 {
			for _, ev := range handle.parser.Feed(buffer[:n]) {
				if ev.Kind != ControlOther {
					handle.sawControl = true
				} else if !handle.sawControl {
					// tmux 시작 전 셸이 내놓는 텍스트(예: "tmux: command not found")를
					// 모아둔다 — 시작 실패 시 에러 메시지에 싣는다.
					if len(ev.Args) > 0 {
						handle.appendEarlyOutput(ev.Args[0])
					}
				}
				m.handleControlEvent(handle, ev)
			}
		}
		if err != nil {
			if !handle.sawControl {
				// control 프로토콜이 한 번도 시작되지 않고 채널이 닫혔다 — 원격에 tmux 가
				// 없거나(-CC 미지원/명령 없음) 시작에 실패한 것이다. 탭을 조용히 닫는 대신
				// EventError 로 표시해 사용자가 원인(tmux 미설치 등)을 알 수 있게 한다.
				m.failTmuxStart(handle)
				return
			}
			// 정상 종료(%exit)는 ControlExit 이벤트에서 이미 remote-exit 로 닫는다.
			// 여기까지 도달한 read 에러는 %exit 없이 채널이 끊긴 것 — 네트워크 단절
			// 등 비정상 단절이므로 transport 로 분류해 renderer 가 탭을 유지한 채
			// 자동 재연결하게 한다. (EOF 를 remote-exit 로 오인하면 SSH 채널 종료가
			// 정상 종료로 처리되어 tmux 탭이 통째로 제거됐다.)
			m.closeSession(handle.id, "control channel closed", "transport")
			return
		}
	}
}

func (m *Manager) handleControlEvent(handle *controlHandle, ev ControlEvent) {
	switch ev.Kind {
	case ControlBegin:
		handle.collecting = true
		handle.collected = nil
	case ControlEnd, ControlError:
		if ev.Kind == ControlError {
			// %error 는 직전 명령(send-keys/refresh-client 등)이 거부된 것이다. 예전엔
			// 조용히 삼켜 2.6 같은 구버전에서 잘못된 문법(예: -H, WxH)이 실패해도 단서가
			// 없었다. 디버그 로그(DOLGATE_TMUX_DEBUG=1)로 원문을 남겨 진단을 돕는다.
			debugTmux("tmux %%error (control %s): %s", handle.id, strings.Join(ev.Args, " "))
			if handle.currentSessionName() == "" {
				handle.attachError = strings.TrimSpace(strings.Join(handle.collected, " "))
			}
		}
		m.flushCollectedLayouts(handle)
	case ControlOther:
		if handle.collecting && len(ev.Args) > 0 {
			handle.collected = append(handle.collected, ev.Args[0])
		}
	case ControlOutput:
		// 흐름 제어로 멈췄던 창이면 잠잠해지는 때를 재기 위해 출력이 온 때를 적는다.
		handle.notePaneOutput(ev.PaneID)
		// 서브셸 재주입을 기다리는 pane 이면 원본 출력으로 프롬프트 안착을 본다(필터 전에).
		handle.observePaneOutput(ev.PaneID, ev.Data)
		// 셸 통합 주입 중이면 그 pane 의 에코를 마커 전까지 숨긴다(없으면 그대로 통과).
		// 설치를 기다리는 pane 에서 133;A 가 왔다 — 훅이 **실제로** 깔렸다. 이때만 서버에 표식을
		// 남긴다. 핸드셰이크 필터의 완료 여부와 무관하게 본다(1.5초 flush 뒤에 와도 설치는 설치다).
		if handle.takeInstallPending(ev.PaneID, ev.Data) {
			m.markPaneIntegratedOnServer(handle, ev.PaneID)
		}
		data, installed := handle.filterPaneOutput(ev.PaneID, ev.Data)
		if installed {
			// 핸드셰이크는 마커 앞을 전부 버린다 — readline 이 Enter 에 낸 줄바꿈도 함께. 그러면
			// 새 프롬프트가 옛 프롬프트 바로 뒤 같은 줄에 붙는다. tmux 버퍼 쪽은 스크립트가 자기
			// 에코를 지우고 한 줄 내려가므로(echoEraseSequence), 렌더러도 같은 모양이 되게 한 줄 내린다.
			data = append([]byte("\r\n"), data...)
		}
		if len(data) > 0 {
			m.emitStream(coretypes.StreamFrame{
				Type:      coretypes.StreamTypeData,
				SessionID: paneSessionID(handle.id, ev.PaneID),
			}, data)
		}
	case ControlLayoutChange:
		m.emit(coretypes.Event{
			Type:      coretypes.EventTmuxLayoutChange,
			SessionID: handle.id,
			Payload: coretypes.TmuxLayoutChangePayload{
				ControlSessionID: handle.id,
				WindowID:         ev.WindowID,
				Layout:           ev.Layout,
				SessionName:      handle.currentSessionName(),
			},
		})
	case ControlWindowAdd:
		m.emitWindow(handle.id, coretypes.EventTmuxWindowAdd, ev.WindowID, "")
		_ = handle.writeStdin(listWindowsCommand)
	case ControlWindowClose:
		m.emitWindow(handle.id, coretypes.EventTmuxWindowClose, ev.WindowID, "")
	case ControlWindowRenamed:
		m.emitWindow(handle.id, coretypes.EventTmuxWindowRenamed, ev.WindowID, ev.Name)
	case ControlSessionChanged:
		// %session-changed $<id> <name>: attach 된 tmux 세션명을 handle 에 기록(이후
		// layout-change payload 에 실린다)하고 renderer 로도 전달해, 세션 그룹 푸터가
		// 호스트명 대신 실제 세션명을 보이게 한다.
		handle.setSessionName(ev.Name)
		m.emit(coretypes.Event{
			Type:      coretypes.EventTmuxSessionChanged,
			SessionID: handle.id,
			Payload: coretypes.TmuxSessionChangedPayload{
				ControlSessionID: handle.id,
				SessionName:      ev.Name,
			},
		})
	case ControlSessionRenamed:
		// rename-session(Ctrl-b $) → 현재 세션 이름을 즉시 갱신(푸터 라벨)하고 세션 목록도
		// 재조회한다. 이게 없으면 재연결 전까지 옛 이름이 남는다.
		if ev.Name != "" {
			handle.setSessionName(ev.Name)
			m.emit(coretypes.Event{
				Type:      coretypes.EventTmuxSessionChanged,
				SessionID: handle.id,
				Payload: coretypes.TmuxSessionChangedPayload{
					ControlSessionID: handle.id,
					SessionName:      ev.Name,
				},
			})
		}
		go m.emitSessions(handle)
	case ControlSessionsChanged:
		// 세션 목록 변화(new/kill/rename) → 재조회해 페이로드와 함께 emit(푸터 메뉴 갱신).
		go m.emitSessions(handle)
	case ControlWindowPaneChanged:
		// 서버의 활성 pane 변경 → renderer가 화면 포커스를 따라오게 한다(키보드 pane 이동).
		m.emitPane(handle.id, coretypes.EventTmuxActivePaneChanged, ev.PaneID)
	case ControlPause:
		m.emitPane(handle.id, coretypes.EventTmuxPaused, ev.PaneID)
	case ControlContinue:
		m.emitPane(handle.id, coretypes.EventTmuxContinue, ev.PaneID)
		// 흐름 제어로 우리가 멈춰 둔 창이다. 멈춘 동안의 출력은 오지 않았으므로 잠잠해지면 다시 그린다.
		if handle.takeFlowPaused(ev.PaneID) {
			m.scheduleQuietRedraw(handle, ev.PaneID)
		}
	case ControlExit:
		if handle.attachError != "" && handle.currentSessionName() == "" {
			m.failControl(handle.id, handle.attachError)
			return
		}
		m.emit(coretypes.Event{
			Type:      coretypes.EventTmuxExit,
			SessionID: handle.id,
			Payload:   coretypes.TmuxExitPayload{ControlSessionID: handle.id, Reason: ev.Name},
		})
		m.closeSession(handle.id, "tmux exited", "remote-exit")
	}
}

func (m *Manager) emitWindow(controlID string, kind coretypes.EventType, windowID, name string) {
	m.emit(coretypes.Event{
		Type:      kind,
		SessionID: controlID,
		Payload:   coretypes.TmuxWindowPayload{ControlSessionID: controlID, WindowID: windowID, Name: name},
	})
}

func (m *Manager) emitPane(controlID string, kind coretypes.EventType, paneID string) {
	m.emit(coretypes.Event{
		Type:      kind,
		SessionID: controlID,
		Payload:   coretypes.TmuxPanePayload{ControlSessionID: controlID, PaneID: paneID},
	})
}

// WriteBytes 는 가상 pane sessionId 로 들어온 입력을 send-keys -H(hex) 로 변환해
// control 채널 stdin 에 기록한다.
func (m *Manager) WriteBytes(sessionID string, data []byte) error {
	controlID, paneID, ok := parsePaneSessionID(sessionID)
	if !ok {
		// control 세션 id 자체로 들어온 raw 입력은 의미가 없다(입력은 pane 으로
		// send-keys 한다). 흡수 직전 control 터미널/자동완성이 보낸 stray write 가
		// 여기로 오는데, 에러를 내면 그 에러가 세션 'error' 이벤트가 되어 control
		// 세션 탭이 죽고 → isTmuxControlConnected=false → 모든 pane 입력이 영구히
		// 막힌다(IDC 서버 freeze 의 근본 원인). 알려진 control 세션이면 조용히 무시.
		if m.getControl(sessionID) != nil {
			return nil
		}
		return fmt.Errorf("not a tmux pane session: %s", sessionID)
	}
	handle := m.getControl(controlID)
	if handle == nil {
		return fmt.Errorf("tmux control session not found: %s", controlID)
	}
	// 버전별 입력 인코딩: 신버전(>=3.1)은 send-keys -H(hex) 한 줄, 구버전(2.6~3.0)은
	// 출력가능 런(-l 리터럴) + 제어바이트(키이름)로 분해한 여러 줄(순서 보존).
	for _, cmd := range encodeInput(paneID, data, handle.version) {
		if err := handle.writeStdin(cmd); err != nil {
			return err
		}
	}
	return nil
}

// controlOf 는 가상 pane sessionId(또는 control sessionId)에서 control 채널 핸들과
// pane id(%N; control sessionId 만 주면 빈 문자열)를 찾는다.
func (m *Manager) controlOf(sessionID string) (*controlHandle, string, error) {
	controlID, paneID, ok := parsePaneSessionID(sessionID)
	if !ok {
		controlID = sessionID
	}
	handle := m.getControl(controlID)
	if handle == nil {
		return nil, "", fmt.Errorf("tmux control session not found: %s", controlID)
	}
	return handle, paneID, nil
}

// SplitPane 은 현재 pane 을 분할한다(direction "h": 좌우, "v": 상하). 결과는 control
// 채널이 %layout-change 로 알려와 renderer 의 workspace 분할에 반영된다.
func (m *Manager) SplitPane(sessionID, direction string) error {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if paneID == "" {
		return fmt.Errorf("not a tmux pane session: %s", sessionID)
	}
	if direction != "h" && direction != "v" {
		direction = "h"
	}
	return handle.writeStdin(fmt.Sprintf("split-window -%s -t %s\n", direction, paneID))
}

// NewWindow 는 새 tmux window 를 만든다(새 탭으로 반영된다).
func (m *Manager) NewWindow(sessionID string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	return handle.writeStdin("new-window\n")
}

// SelectWindow 는 windowID(@N) 로 활성 window 를 바꾼다.
func (m *Manager) SelectWindow(sessionID, windowID string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if windowID == "" {
		return fmt.Errorf("empty window id")
	}
	return handle.writeStdin(fmt.Sprintf("select-window -t %s\n", windowID))
}

// SelectPane 은 paneID(%N) 로 활성 pane 을 바꾼다.
func (m *Manager) SelectPane(sessionID string) error {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if paneID == "" {
		return fmt.Errorf("not a tmux pane session: %s", sessionID)
	}
	return handle.writeStdin(fmt.Sprintf("select-pane -t %s\n", paneID))
}

// RefreshSessionsCommand 는 ControlCommand 로 들어오면 control 채널에 쓰지 않고 세션 목록을
// 즉시 재조회(emitSessions)하는 특수 신호다. 렌더러도 같은 문자열을 보낸다(terminal.ts).
const RefreshSessionsCommand = "__dolssh_refresh_sessions__"

// ControlCommand 은 renderer 키맵이 만든 tmux 명령(예: "select-pane -L -t %0")을
// control 채널로 그대로 보낸다. 단축키 확장용 범용 통로이며, 명령 문자열은 렌더러의
// 고정 키맵에서만 생성된다(사용자 입력 아님). 대상(-t)은 렌더러가 포함해 보낸다.
func (m *Manager) ControlCommand(sessionID, command string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	// 세션 목록 즉시 재조회 신호(드롭다운 열 때). %sessions-changed 가 다른 SSH 연결에서
	// 만든 세션엔 도착 안 하는 경우가 있어, 명시적으로 SSH 보조채널로 재pull 한다.
	if strings.TrimSpace(command) == RefreshSessionsCommand {
		go m.emitSessions(handle)
		return nil
	}
	command = strings.TrimRight(command, "\r\n")
	if command == "" {
		return nil
	}
	return handle.writeStdin(command + "\n")
}

// KillPane 은 paneID(%N) 를 종료한다(마지막 pane 이면 window 가 닫힌다).
func (m *Manager) KillPane(sessionID string) error {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if paneID == "" {
		return fmt.Errorf("not a tmux pane session: %s", sessionID)
	}
	return handle.writeStdin(fmt.Sprintf("kill-pane -t %s\n", paneID))
}

// KillWindow 는 windowID(@N) window 만 종료한다. control 세션·타 window 는 생존한다
// (pane 단위 kill-pane 와 달리 "이 window 닫기" 의도를 정확히 표현).
func (m *Manager) KillWindow(sessionID, windowID string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if windowID == "" {
		return fmt.Errorf("empty window id")
	}
	return handle.writeStdin(fmt.Sprintf("kill-window -t %s\n", windowID))
}

// KillSession 은 이름으로 tmux 세션 전체를 종료한다(kill-session -t <name>). 세션은
// 서버 단위라 control 채널 어느 pane 에서 보내도 동작한다. 현재 attach 중인 세션을
// 죽이면 control 채널이 끊겨 그룹이 닫힌다. 이름 escape 는 RenameWindow 와 동일.
func (m *Manager) KillSession(sessionID, sessionName string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if sessionName == "" {
		return fmt.Errorf("empty session name")
	}
	quoted := "'" + strings.ReplaceAll(sessionName, "'", `'\''`) + "'"
	return handle.writeStdin(fmt.Sprintf("kill-session -t %s\n", quoted))
}

// emitSessions 는 control 세션의 SSH client(보조 exec 채널)로 원격 tmux 세션 목록을
// 조회해 EventTmuxSessionsChanged 로 emit 한다(SSH 감지와 동일 명령/파서 재사용).
// RunWithTimeout 이 최대 3초 블로킹하므로 호출부는 goroutine 으로 돌린다.
func (m *Manager) emitSessions(handle *controlHandle) {
	stdout, _, _ := sshcmd.RunWithTimeout(handle.client, sshsession.TmuxDetectCommand, 3*time.Second)
	payload := sshsession.ParseTmuxDetect(string(stdout))
	if payload.Version == "" {
		return
	}
	m.emit(coretypes.Event{
		Type:      coretypes.EventTmuxSessionsChanged,
		SessionID: handle.id,
		Payload:   payload,
	})
}

// RenameWindow 는 windowID(@N) window 의 이름을 바꾼다(rename-window). 이름에 공백/
// 특수문자가 있을 수 있어 single-quote 로 감싸 escape 한다.
func (m *Manager) RenameWindow(sessionID, windowID, name string) error {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if windowID == "" {
		return fmt.Errorf("empty window id")
	}
	quoted := "'" + strings.ReplaceAll(name, "'", `'\''`) + "'"
	return handle.writeStdin(
		fmt.Sprintf("rename-window -t %s %s\n", windowID, quoted),
	)
}

// Detach 는 detach-client 로 서버 tmux 세션은 살린 채 control 채널만 분리한다.
func (m *Manager) Detach(sessionID string) error {
	controlID, _, ok := parsePaneSessionID(sessionID)
	if !ok {
		controlID = sessionID
	}
	handle := m.getControl(controlID)
	if handle == nil {
		return fmt.Errorf("tmux control session not found: %s", controlID)
	}
	// detach-client 후 control mode 는 %exit 로 채널을 닫는다. 명시적으로도 정리한다.
	_ = handle.writeStdin("detach-client\n")
	m.closeSession(controlID, "detached by client", "client")
	return nil
}

func (m *Manager) Resize(sessionID string, cols, rows int) error {
	controlID, _, ok := parsePaneSessionID(sessionID)
	if !ok {
		controlID = sessionID
	}
	handle := m.getControl(controlID)
	if handle == nil {
		return fmt.Errorf("tmux control session not found: %s", controlID)
	}
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	if err := handle.writeStdin(refreshClientCommand(cols, rows)); err != nil {
		return err
	}
	// 첫 리사이즈가 재연결 복원의 계기다. 렌더러가 실제 크기를 알려주는 첫 순간이고, 그
	// 순서가 중요하다 — 렌더러는 자기 xterm 을 먼저 맞추고 나서 우리에게 알린다
	// (terminal-resize.ts flush: fit → afterResize → sendResize). 그래서 이 시점 이후에
	// 화면을 떠 오면 양쪽 폭이 같다.
	m.restoreOnFirstResize(handle)
	// 리사이즈마다 모든 창의 레이아웃을 다시 묻는다(첫 번째뿐 아니라). 앱 창을 나중에 키워도 비활성
	// 창의 칸 수는 또 굳는다 — 그 창으로 돌아오면 같은 증상이다.
	m.refreshWindowLayoutsAfterSettle(handle)
	return nil
}

// refreshClientCommand 은 refresh-client -C 사이즈 명령을 만든다. 콤마 "W,H" 는 tmux
// 2.6 이전부터 모든 버전이 받는 원래 형식이고 WxH 는 2.9 에서 추가된 것일 뿐이므로,
// 콤마를 항상 쓴다 — 2.6 호환 + 기존(콤마) 동작 무회귀. 끝에 "\n" 포함.
func refreshClientCommand(cols, rows int) string {
	return fmt.Sprintf("refresh-client -C %d,%d\n", cols, rows)
}

// restoreOnFirstResize 는 재연결로 잃은 화면과 터미널 모드를 되돌린다(연결당 1회).
//
// 왜 리사이즈가 계기인가. attach 직후에는 렌더러의 xterm 이 아직 씨앗 크기(120x32)라, 그때
// 화면을 넣으면 그 크기에 그려진 뒤 실제 크기로 늘어나 어긋난다. 렌더러는 tmux pane 의 xterm 을
// **레이아웃 칸 수로 고정**하고(각 pane 의 실제 폭·높이) 그 뒤에 total 크기를 Resize 로 한 번
// 보고한다(TerminalWorkspace). 그래서 그 Resize 가 도착했다 = pane 들의 xterm 이 제 크기다.
//
// 각 pane 의 크기는 tmux 에게 직접 묻는다(list-panes 의 pane_width/height) — 그 값이 렌더러가
// xterm 을 고정한 값과 같다. refresh-client 로 보낸 total 이 pane 크기에 반영될 짧은 틈을 둔다.
func (m *Manager) restoreOnFirstResize(handle *controlHandle) {
	handle.reattachRestore.Do(func() {
		go func() {
			time.Sleep(m.settle())
			if !handle.alive() {
				return
			}
			m.restorePanes(handle, m.paneRestoreStatesOf(handle))
		}()
	})
}

// refreshWindowLayoutsAfterSettle 은 refresh-client 가 pane 크기에 반영된 뒤 **모든 창**의 레이아웃을
// 다시 묻는다(listWindowsLayoutRefreshCommand 주석). 복원과 같은 틈을 두는 이유도 같다 — 그 전에 물으면
// 옛 크기가 온다. 응답은 stream 고루틴이 다른 list-windows 와 똑같이 모아 layout 이벤트로 바꾼다.
func (m *Manager) refreshWindowLayoutsAfterSettle(handle *controlHandle) {
	go func() {
		time.Sleep(m.settle())
		if !handle.alive() {
			return
		}
		_ = handle.writeStdin(listWindowsLayoutRefreshCommand)
	}()
}

// paneRestoreSettle 은 refresh-client 로 보낸 크기가 tmux 의 pane 에 반영될 때까지 두는 틈이다.
const paneRestoreSettle = 400 * time.Millisecond

// settle 은 그 틈의 실제 값이다(테스트가 restoreSettle 로 줄인다).
func (m *Manager) settle() time.Duration {
	if m.restoreSettle > 0 {
		return m.restoreSettle
	}
	return paneRestoreSettle
}

// restorePanes 는 이 control 세션이 붙은 tmux 세션의 모든 pane 을 되돌린다.
func (m *Manager) restorePanes(handle *controlHandle, states []paneRestoreState) {
	for _, state := range states {
		if !handle.alive() {
			return
		}
		screens := m.paneScreensOf(handle, state)
		data := buildPaneRestore(state, screens)
		debugTmux(
			"tmux %s pane %s: 화면 복원 — 대체화면=%v 크기=%dx%d 현재격자=%d행 저장격자=%d행"+
				" 커서=(%d,%d) 마우스=%v/%v/%v/%v %d바이트",
			handle.id, state.paneID, state.alternate == flagOn, state.width, state.height,
			len(screens.current), len(screens.saved),
			state.cursorX, state.cursorY,
			state.mouseStandard, state.mouseButton, state.mouseAll, state.mouseSGR, len(data),
		)
		if len(data) == 0 {
			continue
		}
		m.emitStream(coretypes.StreamFrame{
			Type:      coretypes.StreamTypeData,
			SessionID: paneSessionID(handle.id, state.paneID),
		}, data)
	}
}

// PaneFlowControls 는 tmux 창(가상 세션 id)의 출력을 멈추게 하고 다시 보내게 하는 두 함수를 준다.
// 출력 흐름 제어(internal/flowcontrol 의 StartObserved)가 쓴다.
//
// 모든 창이 제어 채널 하나로 와서 읽기를 멈출 수는 없다. 대신 그 창만 `refresh-client -A '%N:pause'`
// 로 멈추고 `continue` 로 다시 보내게 한다. tmux 는 멈춘 동안에도 프로그램을 계속 돌리고 그 출력은 우리에게
// 보내지 않으므로, 재개(%continue)한 뒤 잠잠해지면 지금 화면을 다시 그린다(scheduleQuietRedraw). 같은 -A 의
// `off` 는 프로그램을 기다리게 할 수 있지만 tmux 3.6b 서버를 죽였다(실측) — 쓰지 않는다.
//
// tmux 3.2 이상인 것이 확인된 연결에서만 ok 다(supportsPaneFlowControl).
func (m *Manager) PaneFlowControls(sessionID string) (pause, resume func(), ok bool) {
	controlID, paneID, ok := parsePaneSessionID(sessionID)
	if !ok || !isPaneID(paneID) {
		return nil, nil, false
	}
	handle := m.getControl(controlID)
	if handle == nil || !handle.version.supportsPaneFlowControl() {
		return nil, nil, false
	}
	pause = func() {
		handle.markFlowPaused(paneID)
		_ = handle.writeStdin(paneFlowCommand(paneID, "pause"))
	}
	resume = func() {
		_ = handle.writeStdin(paneFlowCommand(paneID, "continue"))
	}
	return pause, resume, true
}

func paneFlowCommand(paneID, action string) string {
	return fmt.Sprintf("refresh-client -A '%s:%s'\n", paneID, action)
}

// paneRedrawQuiet 은 멈췄던 창을 다시 그리기 전에 그 창의 출력이 잠잠하기를 기다리는 시간이다.
const paneRedrawQuiet = 100 * time.Millisecond

// redrawQuietDelay 는 그 시간의 실제 값이다(테스트가 redrawQuiet 로 줄인다).
func (m *Manager) redrawQuietDelay() time.Duration {
	if m.redrawQuiet > 0 {
		return m.redrawQuiet
	}
	return paneRedrawQuiet
}

// scheduleQuietRedraw 는 흐름 제어로 멈췄던 창의 출력이 잠잠해지면 지금 화면을 한 번 다시 그리게 한다.
// Ctrl+C 뒤의 프롬프트처럼 멈춘 동안 나온 마지막 화면이 이것으로 보인다.
//
// 재개하자마자 그리지 않는 이유가 둘이다. 화면은 따로 연 exec 로 떠 오므로 제어 채널로 오는 출력과 앞뒤가
// 보장되지 않는다 — 출력이 이어지는 중에 그리면, 떠 둔 옛 화면이 그 뒤에 온 출력(프롬프트)을 덮을 수 있다.
// 그리고 쏟아지는 동안에는 1초에도 수십 번 멈췄다 풀리므로 그때마다 원격에 exec 를 연다. 잠잠해진 뒤에
// 한 번 그리면 둘 다 없다. 그리는 동안 출력이 오면 다시 잠잠해진 뒤 한 번 더 그린다.
func (m *Manager) scheduleQuietRedraw(handle *controlHandle, paneID string) {
	handle.flowMu.Lock()
	defer handle.flowMu.Unlock()
	state := handle.redrawLocked(paneID)
	if state.timer != nil {
		return // 걸려 있는 타이머가 울릴 때 마지막 출력부터 다시 잰다
	}
	state.timer = time.AfterFunc(m.redrawQuietDelay(), func() { m.quietRedrawDue(handle, paneID) })
}

func (m *Manager) quietRedrawDue(handle *controlHandle, paneID string) {
	handle.flowMu.Lock()
	state := handle.redraws[paneID]
	state.timer = nil
	// 아직 멈춰 있으면 재개(%continue) 때, 그리는 중이면 그리기가 끝날 때 다시 건다.
	if !handle.alive() || state.paused || state.drawing || !state.stale {
		handle.flowMu.Unlock()
		return
	}
	if wait := m.redrawQuietDelay() - time.Since(state.lastOutput); wait > 0 {
		state.timer = time.AfterFunc(wait, func() { m.quietRedrawDue(handle, paneID) })
		handle.flowMu.Unlock()
		return
	}
	state.stale = false
	state.drawing = true
	state.dirty = false
	handle.flowMu.Unlock()

	m.drawPaneNow(handle, paneID)

	handle.flowMu.Lock()
	state.drawing = false
	if state.dirty {
		state.stale = true
		state.dirty = false
	}
	again := state.stale && !state.paused
	handle.flowMu.Unlock()
	if again {
		m.scheduleQuietRedraw(handle, paneID)
	}
}

// drawPaneNow 는 창 하나의 지금 화면을 재연결 복원과 같은 바이트로 그 창에 보낸다.
func (m *Manager) drawPaneNow(handle *controlHandle, paneID string) {
	for _, state := range m.paneRestoreStatesOf(handle) {
		if state.paneID != paneID {
			continue
		}
		if data := buildPaneRestore(state, m.paneScreensOf(handle, state)); len(data) > 0 {
			m.emitStream(coretypes.StreamFrame{
				Type:      coretypes.StreamTypeData,
				SessionID: paneSessionID(handle.id, paneID),
			}, data)
		}
	}
}

// paneRestoreStatesOf·paneScreensOf 는 조회를 한 자리로 모은다(테스트가 갈아끼운다).
func (m *Manager) paneRestoreStatesOf(handle *controlHandle) []paneRestoreState {
	if m.paneRestoreStates != nil {
		return m.paneRestoreStates(handle)
	}
	return queryPaneRestoreStates(handle, handle.currentSessionName())
}

func (m *Manager) paneScreensOf(handle *controlHandle, state paneRestoreState) paneRestoreScreens {
	if m.paneScreens != nil {
		return m.paneScreens(handle, state)
	}
	return queryPaneScreens(handle, state)
}

// markPaneIntegratedOnServer 는 "이 pane 에 셸 통합을 심었다" 를 tmux 서버에 남긴다.
//
// 우리 맵(controlHandle.integrated)은 연결과 함께 사라지므로 재연결이면 다시 심으려 한다.
// 그런데 pane 의 셸은 같은 프로세스라 훅이 그대로 있다 — 다시 심으면 그 init 의 에코가 화면에
// 남는다(실제로 그렇게 화면을 더럽혔다). tmux 서버의 pane 옵션은 detach 를 넘어 살아남는다.
func (m *Manager) markPaneIntegratedOnServer(handle *controlHandle, paneID string) {
	if handle == nil || handle.client == nil || !isPaneID(paneID) {
		return
	}
	// 구버전(< 3.0)은 pane 옵션이 없어 세션 옵션에 pane 번호를 붙여 둔다(paneIntegratedOption).
	scope, name := paneIntegratedOption(paneID, handle.version)
	if scope != "" {
		scope += " "
	}
	go func() {
		command := "command -v tmux >/dev/null 2>&1 && tmux set-option " + scope + "-t " +
			sshcmd.QuotePosix(paneID) + " " + name + " " + paneIntegratedMarker
		_, _, _ = sshcmd.RunWithTimeout(handle.client, command, paneStateTimeout)
	}()
}

func (m *Manager) Disconnect(sessionID string) error {
	controlID, _, ok := parsePaneSessionID(sessionID)
	if !ok {
		controlID = sessionID
	}
	m.closeSession(controlID, "client requested disconnect", "client")
	return nil
}

func (m *Manager) HasSession(sessionID string) bool {
	controlID, _, ok := parsePaneSessionID(sessionID)
	if !ok {
		controlID = sessionID
	}
	return m.getControl(controlID) != nil
}

func (m *Manager) getControl(controlID string) *controlHandle {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.controls[controlID]
}

// detachControl 은 맵에서 핸들을 제거하고 채널/세션/클라이언트를 1회 정리한다.
// 이미 제거됐으면 nil 을 반환한다(중복 종료 no-op). 이벤트는 호출부가 emit 한다.
func (m *Manager) detachControl(controlID string) *controlHandle {
	m.mu.Lock()
	handle := m.controls[controlID]
	if handle != nil {
		delete(m.controls, controlID)
	}
	m.mu.Unlock()
	if handle == nil {
		return nil
	}
	handle.closer.Do(func() {
		close(handle.closed)
		handle.stopPaneIdleFlush()
		// 연결부터 끊는다(sshsession.closeSession 과 같은 이유). 서버가 답 없이 사라지면 보조 채널을 여는
		// 작업자가 잠금을 쥔 채 멈추고 아래 작업자 정리가 그 잠금을 기다려, 연결을 맨 끝에 끊으면 탭이 닫히지
		// 않았다. 이미 써 둔 detach-client 는 소켓을 닫아도 커널이 먼저 보낸다.
		if handle.client != nil {
			_ = handle.client.Close()
		}
		handle.closeCompletionWorker()
		if handle.stdin != nil {
			_ = handle.stdin.Close()
		}
		if handle.session != nil {
			_ = handle.session.Close()
		}
	})
	return handle
}

func (m *Manager) closeSession(controlID, message, reason string) {
	// 아직 붙는 중이면 그 작업부터 끊고, 기다리던 물음도 접는다.
	//
	// 아래 detachControl 은 **핸들이 등록된 뒤에만** 뭔가를 한다. 붙는 중에는 핸들이 없어서
	// 예전에는 여기서 그냥 돌아갔고, 그동안 dial 은 계속 돌았다 — 탭을 닫아도 연결이 백그라운드에
	// 남는 그 상태다(sshsession 과 같은 이유).
	m.dialer.CancelInFlight(controlID)
	m.dialer.CancelChallenges(controlID)

	if m.detachControl(controlID) == nil {
		return
	}
	m.emit(coretypes.Event{
		Type:      coretypes.EventClosed,
		SessionID: controlID,
		Payload:   coretypes.ClosedPayload{Message: message, Reason: reason},
	})
}

// failTmuxStart 는 control 프로토콜이 시작되기 전에 채널이 닫혔을 때(=원격 tmux 부재/
// 시작 실패) 호출된다. closeSession(EventClosed) 대신 EventError 를 emit 해 renderer 가
// 탭을 제거하지 않고 에러 상태로 유지하게 한다. 메시지는 자동 재연결 분류기에서
// transient 로 잡히지 않으므로(=재연결 루프 없음) 사용자가 수동으로 다시 시도한다.
func (m *Manager) failTmuxStart(handle *controlHandle) {
	msg := "원격 호스트에서 tmux 제어 모드를 시작하지 못했습니다. tmux 가 설치되어 있는지 확인하세요."
	if detail := strings.TrimSpace(string(handle.earlyOutput)); detail != "" {
		msg += " (" + detail + ")"
	}
	m.failControl(handle.id, msg)
}

// failControl 은 붙지 못한 control 세션을 이유와 함께 끝낸다. 탭은 에러 상태로 남는다.
func (m *Manager) failControl(controlID, message string) {
	if m.detachControl(controlID) == nil {
		return
	}
	m.emit(coretypes.Event{
		Type:      coretypes.EventError,
		SessionID: controlID,
		Payload:   coretypes.ErrorPayload{Message: message},
	})
}

// appendEarlyOutput 은 control 프로토콜 시작 전 셸 출력 줄을 에러 메시지용으로 모은다
// (과도 누적 방지 위해 상한). stream 고루틴 단독 접근.
func (h *controlHandle) appendEarlyOutput(line string) {
	line = strings.TrimSpace(line)
	if line == "" || len(h.earlyOutput) >= 512 {
		return
	}
	if len(h.earlyOutput) > 0 {
		h.earlyOutput = append(h.earlyOutput, ' ')
	}
	h.earlyOutput = append(h.earlyOutput, line...)
}

// keepAlive 는 control 채널 위에서 주기적으로 probe 를 보내 죽은 소켓을 감지한다
// (sshsession.keepAlive 와 동일 로직, controlHandle 단위). 단발 블립으로 멀쩡한
// 세션을 죽이지 않도록 연속 실패가 임계값에 도달해야 reason="keepalive" 로 닫는다.
func (m *Manager) keepAlive(handle *controlHandle) {
	ticker := time.NewTicker(m.config.SSHKeepAliveInterval)
	defer ticker.Stop()

	consecutiveFailures := 0
	for {
		select {
		case <-handle.closed:
			return
		case <-ticker.C:
			if rtt, ok := m.sendKeepAliveProbe(handle); ok {
				consecutiveFailures = 0
				// probe round-trip 을 탭 인디게이터용 RTT 로 보고(handle.id=controlSessionId).
				// 렌더러가 controlSessionId 로 tmux 그룹을 찾아 표시한다. rtt==0 은 종료 센티넬.
				if rtt > 0 {
					m.emit(coretypes.Event{
						Type:      coretypes.EventLatency,
						SessionID: handle.id,
						Payload:   coretypes.LatencyPayload{RoundTripMs: int(rtt.Milliseconds())},
					})
				}
				continue
			}
			consecutiveFailures++
			if consecutiveFailures >= m.config.SSHKeepAliveMaxFailures {
				m.closeSession(
					handle.id,
					fmt.Sprintf("tmux keepalive failed after %d attempts", consecutiveFailures),
					"keepalive",
				)
				return
			}
		}
	}
}

// sendKeepAliveProbe 는 probe 한 번을 보내고 타임아웃 내 round-trip 성공 여부를 반환한다.
// SendRequest 를 고루틴으로 감싸 커널 TCP 타임아웃에 끌려가지 않고 간격 기반으로 감지한다.
func (m *Manager) sendKeepAliveProbe(handle *controlHandle) (time.Duration, bool) {
	start := time.Now()
	resultCh := make(chan error, 1)
	go func() {
		_, _, err := handle.client.SendRequest("keepalive@openssh.com", true, nil)
		resultCh <- err
	}()
	select {
	case err := <-resultCh:
		return time.Since(start), err == nil
	case <-time.After(m.config.SSHKeepAliveProbeTimeout):
		return 0, false
	case <-handle.closed:
		// 종료 중이면 실패로 치지 않는다(곧 keepAlive 루프가 빠져나간다). rtt=0 센티넬.
		return 0, true
	}
}

// --- sshSessionManager 인터페이스의 나머지(tmux 에서는 미지원/무의미) ---

func (m *Manager) RespondKeyboardInteractive(sessionID, challengeID string, responses []string) error {
	return fmt.Errorf("keyboard-interactive not supported for tmux control mode")
}

// CollectAutocomplete 는 control 세션의 SSH client 로 보조 exec 채널에서 history+PATH
// 스냅샷을 회수한다(sshsession 과 동일 패턴). 인터랙티브 control 채널 무영향. pane 별
// cwd 는 반영하지 않는 control 세션 단위 스냅샷이다.
func (m *Manager) CollectAutocomplete(sessionID string, revision int) (autocomplete.Result, error) {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return autocomplete.Unsupported(), nil
	}
	stdout, _, err := sshcmd.RunWithTimeout(
		handle.client,
		autocomplete.RemoteSnapshotCommand(),
		3*time.Second,
	)
	if err != nil {
		return autocomplete.Degraded("", "metadata-unavailable"), nil
	}
	return autocomplete.ParseSnapshot(stdout, revision), nil
}

// ReinjectShellIntegration 는 pane 안에서 서브셸(sudo su·docker exec·중첩 ssh)로 들어간 뒤
// 통합을 다시 심는다. pane 은 생성 시 1회만 주입했으므로 그 서브셸에는 훅이 없었다 — 명령 상태와
// cwd 가 그대로 굳는다.
//
// 바로 쓰지 않는다. 아직 연결·인증 중인 셸에 쓰면 입력이 망가지므로, 새 프롬프트가 안착할 때까지
// 기다렸다가(pane 별 게이트) 그때 echo 억제를 무장하고 send-keys 로 보낸다. 프롬프트가 끝내 오지
// 않으면(비대화형 프로그램 등) 아무것도 하지 않는다 — 손대지 않는 편이 안전하다.
//
// shell 은 렌더러가 실행된 명령에서 알아낸 셸 이름이다(모르면 빈 문자열).
func (m *Manager) ReinjectShellIntegration(sessionID string, shell string) error {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if paneID == "" {
		return nil // pane 세션이 아니면 할 일 없음
	}
	// 정착(출력이 잠잠해짐)은 "프롬프트가 떴다" 가 아니다 — 서브셸이 아니라 vi 가 떠서 조용해진
	// 것일 수도 있다(원격 rc 가 tmux·vim 을 띄우는 호스트가 실제로 있다). 설치 경로는 타이핑 전에
	// pane 상태를 보는데 이 경로만 정착만 믿고 타이핑했다. **타이핑 직전에 화면을 묻고, 프롬프트에서
	// 기다리는 상태가 아니면 아무것도 보내지 않는다** — 원격에 이상한 것이 입력되는 것보다 깔끔히
	// 포기하는 편이 낫다. 그때 실행 중으로 남을 명령 블록은 닫아 준다(CommandFinishedMarker 주석).
	//
	// 무장 시점이 아니라 **정착 시점**에 묻는다. 그 사이 화면이 바뀌는 것이 바로 이 가드가 잡는 상황이다.
	typable := func() bool {
		if m.paneStateOf(handle, paneID).screenTypable() {
			return true
		}
		m.emitStream(
			coretypes.StreamFrame{Type: coretypes.StreamTypeData, SessionID: sessionID},
			[]byte(autocomplete.CommandFinishedMarker),
		)
		return false
	}
	// 셸을 모르면 프로브 한 줄로 먼저 묻는다. 예전에는 겸용 스크립트를 보냈고, 그것이 여러 줄이라
	// dash·busybox pane 에서 화면에 그대로 남았다. 기다림·판정은 다른 전송과 같은 절차다.
	shellintegration.ArmReinject(shellintegration.ReinjectTarget{
		Gate:      handle.paneReinjectGate(paneID),
		ShellHint: shell,
		Alive:     handle.alive,
		Inject: func(resolved string) {
			if !typable() {
				return
			}
			// viaTmuxBuffer=false: 서브셸은 중첩 ssh 로 다른 호스트일 수 있어, 그 셸의 `tmux`
			// 는 우리 서버를 가리키지 않는다.
			m.writePaneShellIntegration(
				sessionID,
				handle,
				paneID,
				autocomplete.ShellIntegrationInitLines(resolved),
				false,
				paneEchoSpot{},
			)
		},
		Probe: func() {
			if !typable() {
				return
			}
			m.probePaneShellThenInject(sessionID, handle, paneID)
		},
	})
	return nil
}

// probePaneShellThenInject 는 pane 에 "누구냐" 한 줄을 보내고, 답이 오면 그 셸 것만 넣는다.
func (m *Manager) probePaneShellThenInject(
	sessionID string,
	handle *controlHandle,
	paneID string,
) {
	command := autocomplete.ShellProbeCommand()
	_ = shellintegration.ProbeShellThenInject(shellintegration.ProbeTarget{
		Probe:        handle.paneShellProbe(paneID),
		Handshake:    handle.ensurePaneHandshake(paneID),
		ProbeCommand: command,
		Write: func(data []byte) error {
			for _, cmd := range encodeInput(paneID, data, handle.version) {
				if err := handle.writeStdin(cmd); err != nil {
					return err
				}
			}
			return nil
		},
		Emit: func(data []byte) {
			m.emitStream(coretypes.StreamFrame{
				Type: coretypes.StreamTypeData, SessionID: sessionID,
			}, data)
		},
		OnUnsupported: func() {
			// dash·busybox 등. 넣을 것이 없다.
			// 실행 중으로 남을 명령 블록을 닫는다(CommandFinishedMarker 주석 참고).
			m.emitStream(coretypes.StreamFrame{
				Type:      coretypes.StreamTypeData,
				SessionID: sessionID,
			}, []byte(autocomplete.CommandFinishedMarker))
		},
		OnShell: func(shell string) {
			normalized := shellintegration.NormalizeRemoteShell(shell)
			if normalized == "" {
				m.emitStream(coretypes.StreamFrame{
					Type:      coretypes.StreamTypeData,
					SessionID: sessionID,
				}, []byte(autocomplete.CommandFinishedMarker))
				return
			}
			m.writePaneShellIntegration(
				sessionID, handle, paneID,
				autocomplete.ShellIntegrationInitLines(normalized), false, paneEchoSpot{},
			)
		},
		Done:    handle.closed,
		Timeout: shellIntegrationFlushDelay,
	})
}

// writePaneShellIntegration 는 echo 억제를 무장하고 pane 에 주입 줄들을 보낸다.
//
// 로컬·SSH 재주입과 달리 여기서는 앞 프롬프트 줄을 지우지 않는다(`\r\x1b[2K`). pane 화면은
// tmux 가 자기 버퍼로 들고 있어서, 우리가 스트림에 지우기를 끼워 넣으면 렌더러 화면만 바뀌고
// tmux 가 다시 그릴 때(창 전환 등) 되살아난다 — 두 화면이 어긋나느니 프롬프트가 한 번 더 남는
// 편이 낫다.
func (m *Manager) writePaneShellIntegration(
	sessionID string,
	handle *controlHandle,
	paneID string,
	commands []string,
	viaTmuxBuffer bool,
	spot paneEchoSpot,
) {
	// 본문을 그대로 타이핑하면 그 에코가 tmux 의 pane 버퍼에 남아, 나중에 그 버퍼를 다시 그릴
	// 때(창 전환·재연결) 스크립트 전문이 화면에 나타난다. tmux 버퍼로 우회해 흔적을 한 줄로 줄인다.
	commands = paneInjectCommands(handle, paneID, commands, viaTmuxBuffer, spot)
	handle.armPaneHandshake(paneID, commands)
	// 붙든 echo 꼬리는 출력이 멎으면 내보낸다(Handshake.SetIdleFlush 주석). 이게 없으면 한 프레임
	// 그리고 멎는 TUI(vi·htop)에서 마지막 글자가 화면에 닿지 않는다.
	if hs := handle.paneHandshake(paneID); hs != nil {
		paneSession := paneSessionID(handle.id, paneID)
		hs.SetIdleFlush(func(data []byte) {
			if !handle.alive() {
				return
			}
			m.emitStream(coretypes.StreamFrame{
				Type:      coretypes.StreamTypeData,
				SessionID: paneSession,
			}, data)
		})
	}
	// 표식은 이 pane 에서 **다음 133;A 가 오면** 남긴다(ControlOutput). 에코 숨김의 1.5초 flush
	// 와는 별개다 — 느린 호스트에서 마커가 flush 뒤에 오면 예전 코드는 설치를 "미확인" 으로 두어
	// 재연결마다 다시 심었다. 그것이 진짜 무한 반복이다.
	handle.setInstallPending(paneID)
	for _, command := range commands {
		for _, cmd := range encodeInput(paneID, []byte(command), handle.version) {
			if err := handle.writeStdin(cmd); err != nil {
				m.flushPaneShellIntegration(sessionID, handle, paneID)
				return
			}
		}
	}
	// 표식은 여기서 남기지 않는다 — 마커(133;A)가 실제로 도착한 곳(ControlOutput)에서 남긴다.
	// 마커가 끝내 안 오면(느린/비호환 셸) 붙잡고 있던 출력을 놓아준다.
	go func() {
		time.Sleep(shellIntegrationFlushDelay)
		m.flushPaneShellIntegration(sessionID, handle, paneID)
	}()
}

func (m *Manager) flushPaneShellIntegration(sessionID string, handle *controlHandle, paneID string) {
	hs := handle.paneHandshake(paneID)
	if hs == nil {
		return
	}
	if flushed := hs.Flush(); len(flushed) > 0 {
		m.emitStream(coretypes.StreamFrame{
			Type:      coretypes.StreamTypeData,
			SessionID: sessionID,
		}, flushed)
	}
}

// InstallShellIntegration 는 pane 의 셸에 OSC 133/7 통합 스크립트를 send-keys 로 주입해
// pane 안에서도 자동완성/프롬프트 인식이 동작하게 한다(control mode pane 은 가상 세션이라
// 기존엔 no-op 이었다). 주입 명령의 에코는 pane 별 핸드셰이크로 마커 전까지 숨긴다.
//
// **쓰기 전에 pane 앞에 무엇이 있는지 tmux 에게 묻는다.** SSH·로컬 세션은 셸이 막 뜬 순간에
// 설치하므로 "지금 프롬프트다" 가 공짜로 참이지만, pane 의 셸은 연결보다 오래 산다 — 재연결은
// 하던 일 그대로인 옛 셸로 돌아온다. 묻지 않고 보내던 동안, vi 로 편집하다 재연결하면 프로브
// 한 줄이 그대로 편집 중인 파일에 입력됐다.
//
// 셸이 아닌 것이 앞에 있으면(vi·htop·copy mode) 지금은 아무것도 쓰지 않고, 그 pane 의 프롬프트가
// 돌아올 때까지 게이트로 기다린다. 프롬프트가 끝내 오지 않으면 아무 일도 일어나지 않는다.
func (m *Manager) InstallShellIntegration(sessionID string) error {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil {
		return err
	}
	if paneID == "" {
		return nil // pane 세션이 아니면 할 일 없음
	}
	// 이미 이 pane 에 셸 통합을 주입했으면 재주입하지 않는다(윈도우 전환 시 renderer
	// remount 가 매번 호출 → 재주입 시 init 스크립트가 다시 실행되며 프롬프트가 중복 출력).
	if handle.integrationDone(paneID) {
		// 새 renderer(창 전환·자동완성 재활성화)도 준비 상태를 받아야 한다.
		m.restorePaneAutocomplete(sessionID, m.paneStateOf(handle, paneID))
		return nil
	}
	// 프롬프트에 있으면 pane_current_command 가 셸 이름 자체다 — 그러면 프로브를 타이핑할
	// 이유가 없다. 예전에는 "pane 의 셸은 알 수 없다" 며 늘 한 줄을 써 넣어 물어봤다(보조 exec
	// 채널로는 로그인 셸만 알 수 있고 pane 이 띄운 셸은 모른다). tmux 서버가 그 답을 갖고 있다.
	state := m.paneStateOf(handle, paneID)
	debugTmux(
		"tmux %s pane %s: 셸 통합 설치 판정 — command=%q alternate=%v mode=%v 심어짐=%v 응답=%v",
		handle.id, paneID, state.command, state.alternateOn, state.inMode,
		state.integrated, state.known,
	)
	// 재연결이면 pane 의 셸에 훅이 이미 있다(같은 프로세스다). 다시 심으면 그 init 의 에코가
	// 화면에 남는다 — tmux 서버에 남긴 표식으로 그걸 막는다.
	if state.integrated {
		handle.markIntegrated(paneID)
		m.restorePaneAutocomplete(sessionID, state)
		return nil
	}
	if shell := state.shellAtPrompt(); shell != "" {
		if !handle.markIntegrated(paneID) {
			return nil
		}
		m.writePaneShellIntegration(
			sessionID,
			handle,
			paneID,
			autocomplete.ShellIntegrationInitLines(shell),
			true,
			paneEchoSpot{cursorX: state.cursorX, cursorY: state.cursorY, width: state.width, height: state.height},
		)
		return nil
	}
	m.armPaneInstallOnPrompt(sessionID, handle, paneID)
	return nil
}

// 재attach 는 화면만 복원하므로 옛 OSC 133;A 가 새 renderer 에 도착하지 않는다.
// 훅이 확인된 셸 프롬프트라면 준비 상태를 별도로 복원한다. A 를 합성하면 이미 입력한
// 명령 버퍼를 지우므로, 화면·입력에 손대지 않는 이벤트를 쓴다.
func (m *Manager) restorePaneAutocomplete(sessionID string, state paneState) {
	shell := state.shellAtPrompt()
	if !state.integrated || shell == "" {
		return
	}
	m.emit(coretypes.Event{
		Type:      coretypes.EventTerminalAutocompleteShellState,
		SessionID: sessionID,
		Payload: coretypes.TerminalAutocompleteShellStatePayload{
			Kind: "integrationRestored", Shell: shell, Cwd: state.cwd,
		},
	})
}

// armPaneInstallOnPrompt 는 "지금은 셸이 아니다" 로 판정된 pane 의 설치를 프롬프트가 안착할
// 때까지 미룬다.
//
// 서브셸 재주입과 **같은 게이트·같은 판정**을 쓴다. 그래서 재연결한 pane 의 bash 가 detach 를
// 넘어 훅을 그대로 갖고 있으면(프롬프트에 우리 마커가 이미 있으면) ArmReinject 가 알아보고
// 아무것도 쓰지 않는다 — 재연결의 정상 경로에서는 주입 자체가 사라진다.
//
// 미루는 경로는 integrated 플래그를 쓰지 않고 둔다. 게이트가 프롬프트를 못 보고 시간이
// 지나가면(사용자가 vi 에 오래 머무름) 다음 호출(윈도우 전환 등)이 다시 시도할 수 있어야 한다.
// armPaneInstallOnPrompt 는 pane 의 셸이 프롬프트에 올 때까지 기다렸다가 심는다.
//
// 프롬프트를 **출력 모양으로 알아보지 않는다.** 예전에는 꼬리가 `$ # % >` 로 끝나야 프롬프트로 봤는데,
// zsh 의 RPROMPT(시각·git 브랜치)가 그 뒤에 그려지거나 `λ` 처럼 다른 글자로 끝나는 프롬프트는 영영
// 걸리지 않았다. 새 창·분할 pane 은 렌더러가 탭이 생기는 즉시 — 셸이 프롬프트를 그리기 전에 — 설치를
// 요청하므로 늘 이 길로 오고, 그런 프롬프트를 쓰는 호스트에서는 첫 pane 만 통합이 되고 그 뒤의 pane 은
// 전부 빠졌다(첫 pane 은 이미 그려진 뒤라 직접 경로로 갔다).
//
// tmux 에는 정답이 있다. 출력이 잠잠해질 때마다 pane 상태를 물어 셸이 프롬프트에 있으면 심고, 아니면
// (아직 기동 중, vi 가 떠 있음) 다음에 잠잠해질 때 다시 묻는다. 기다림의 상한은 그대로다 — 상한에
// 닿으면 마지막으로 한 번 더 보고 끝낸다(프롬프트가 그려진 뒤 출력이 없어 잠잠해질 기회가 없던 경우).
func (m *Manager) armPaneInstallOnPrompt(sessionID string, handle *controlHandle, paneID string) {
	gate := handle.paneReinjectGate(paneID)
	deadline := time.Now().Add(autocomplete.PromptSettleMaxWait)
	// tryInstall 은 "이 시도로 끝났다" 를 돌려준다 — 심었거나, 심을 필요가 없거나, 세션이 없다.
	tryInstall := func() bool {
		if !handle.alive() {
			return true
		}
		state := m.paneStateOf(handle, paneID)
		debugTmux(
			"tmux %s pane %s: 미룬 설치 재판정 — command=%q cursor=(%d,%d) alternate=%v mode=%v 응답=%v",
			handle.id, paneID, state.command, state.cursorX, state.cursorY,
			state.alternateOn, state.inMode, state.known,
		)
		if state.integrated {
			handle.markIntegrated(paneID)
			m.restorePaneAutocomplete(sessionID, state)
			return true
		}
		shell := state.shellAtPrompt()
		if shell == "" {
			return false
		}
		// 게이트가 터진 뒤에야 자리를 차지한다 — 그 사이 다른 호출이 먼저 설치했으면 멈춘다.
		if !handle.markIntegrated(paneID) {
			return true
		}
		m.writePaneShellIntegration(
			sessionID, handle, paneID,
			autocomplete.ShellIntegrationInitLines(shell), true,
			paneEchoSpot{cursorX: state.cursorX, cursorY: state.cursorY, width: state.width, height: state.height},
		)
		return true
	}
	var arm func()
	arm = func() {
		if time.Now().After(deadline) {
			return
		}
		gate.ArmQuiet(
			func([]byte) {
				if !tryInstall() {
					arm()
				}
			},
			func() { tryInstall() },
		)
	}
	arm()
}

func (m *Manager) FlushShellIntegration(sessionID string) {
	handle, paneID, err := m.controlOf(sessionID)
	if err != nil || paneID == "" {
		return
	}
	if hs := handle.paneHandshake(paneID); hs != nil {
		if flushed := hs.Flush(); len(flushed) > 0 {
			m.emitStream(coretypes.StreamFrame{
				Type:      coretypes.StreamTypeData,
				SessionID: sessionID,
			}, flushed)
		}
	}
}

// RunCompletionCommand 는 보조 exec 채널에서 짧은 read-only 완성 명령을 실행한다.
//
// 실행 경로는 SSH 세션과 **같은 함수**다(autocomplete.RunCompletion) — 예전에는 이 파일에 같은
// 코드가 따로 있었고, 그러다 sudo 되물리기가 SSH 쪽에만 들어가 같은 세션 패널이 SSH 탭에서는
// 도커를 읽고 tmux 탭에서는 못 읽었다.
//
// 보조 채널 기본 cwd(홈) 기준이라 pane 이 cd 한 실제 경로는 반영하지 못한다(MVP 한계).
func (m *Manager) RunCompletionCommand(
	sessionID, command string,
	background, elevate bool,
) (sshcmd.CompletionOutput, error) {
	handle, _, err := m.controlOf(sessionID)
	if err != nil {
		return sshcmd.CompletionOutput{ExitCode: sshcmd.ExitCodeUnknown}, err
	}
	return autocomplete.RunCompletion(
		autocomplete.PoolTarget(
			handle.getCompletionPool(),
			handle.client,
			// 비밀번호로 붙은 연결만 되물릴 값을 갖는다. 한 번 거절당한 뒤에는 내주지 않는다.
			&handle.sudo,
		),
		command,
		background,
		elevate,
	)
}

func (h *controlHandle) getCompletionPool() *sshcmd.WorkerPool {
	h.completionPoolMu.Lock()
	defer h.completionPoolMu.Unlock()
	if h.completionPool == nil {
		h.completionPool = sshcmd.NewWorkerPool(h.client)
	}
	return h.completionPool
}

func (h *controlHandle) closeCompletionWorker() {
	h.completionPoolMu.Lock()
	pool := h.completionPool
	h.completionPool = nil
	h.completionPoolMu.Unlock()
	if pool != nil {
		_ = pool.Close()
	}
}

// hexBytes 는 send-keys -H 가 받는 공백 구분 hex 문자열로 변환한다.
func hexBytes(data []byte) string {
	if len(data) == 0 {
		return ""
	}
	parts := make([]string, len(data))
	for i, b := range data {
		parts[i] = fmt.Sprintf("%02x", b)
	}
	return strings.Join(parts, " ")
}

func (h *controlHandle) writeStdin(s string) error {
	h.stdinMu.Lock()
	defer h.stdinMu.Unlock()
	_, err := h.stdin.Write([]byte(s))
	return err
}

// flushCollectedLayouts 는 list-windows 응답(%begin~%end 사이)에서 모은 "@id <layout>"
// 라인을 layout 이벤트로 변환해 emit 한다.
func (m *Manager) flushCollectedLayouts(handle *controlHandle) {
	if !handle.collecting {
		return
	}
	handle.collecting = false
	rows := make([]listWindowsRow, 0, len(handle.collected))
	for _, line := range handle.collected {
		if win, ok := parseListWindowsLine(line); ok {
			rows = append(rows, win)
		}
	}
	handle.collected = nil
	// **활성 창을 먼저 내보낸다.**
	//
	// 렌더러는 이 그룹의 첫 layout 이벤트로 그룹을 만들면서 그 창을 활성 창으로 삼고, 뒤이어 오는
	// `active` 창이 있으면 그때 옮긴다. 그래서 비활성 창이 먼저 오면 **그 찰나에 그 창이 활성**이 되고,
	// 그 한 프레임 동안 그 창의 pane 들이 xterm 을 만들어 버린다 — 그것도 attach 시점의 낡은 칸 수로
	// (아직 우리 크기를 tmux 에 알리기 전이라 세션 생성 크기다). 숨겨진 pane 은 리사이즈되지 않으므로
	// (clientWidth 0 가드) 그 낡은 격자가 그대로 남고, 정착 뒤 떠 온 복원 화면이 거기 그려져 어긋난다.
	// vi 는 스스로 다시 그리지 않아 깨진 채 남는다(htop 은 자가 치유). 실기기 증상이 이것이었고, E2E 로
	// "전환 전 vi xterm 존재=true 격자=100x50 (tmux 는 81x59)" 로 확인했다.
	//
	// 활성 창을 먼저 보내면 그룹이 처음부터 옳은 창을 활성으로 잡아 그 찰나가 없어지고, 비활성 창의
	// pane 은 사용자가 전환할 때 비로소 — 그때의 올바른 칸 수로 — 만들어진다(그 사이 복원 바이트는
	// pendingWrites 에 쌓였다가 순서대로 재생된다).
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].active && !rows[j].active })
	for _, win := range rows {
		windowIndex := win.index // 포인터로 전달해 index 0 이 omitempty 로 누락되지 않게.
		m.emit(coretypes.Event{
			Type:      coretypes.EventTmuxLayoutChange,
			SessionID: handle.id,
			Payload: coretypes.TmuxLayoutChangePayload{
				ControlSessionID: handle.id,
				WindowID:         win.id,
				Layout:           win.layout,
				Index:            &windowIndex,
				Name:             win.name,
				Active:           win.active,
				SessionName:      handle.currentSessionName(),
			},
		})
	}
}

type listWindowsRow struct {
	id     string
	index  int
	active bool
	name   string
	layout string
}

// parseListWindowsLine 은 "@id index active name... layout" 형식 한 줄을 파싱한다.
// name 은 공백을 포함할 수 있고 layout 은 공백이 없으므로, 앞 3토큰을 SplitN 으로 떼고
// 나머지에서 마지막 공백 뒤를 layout, 그 앞을 name 으로 본다(name 이 비어도 안전).
func parseListWindowsLine(line string) (listWindowsRow, bool) {
	parts := strings.SplitN(strings.TrimSpace(line), " ", 4)
	if len(parts) < 4 {
		return listWindowsRow{}, false
	}
	id := parts[0]
	if !strings.HasPrefix(id, "@") {
		return listWindowsRow{}, false
	}
	index, _ := strconv.Atoi(parts[1])
	active := parts[2] == "1"
	rest := parts[3]
	var name, layout string
	if sp := strings.LastIndex(rest, " "); sp >= 0 {
		name = rest[:sp]
		layout = rest[sp+1:]
	} else {
		layout = rest
	}
	if layout == "" {
		return listWindowsRow{}, false
	}
	return listWindowsRow{id: id, index: index, active: active, name: name, layout: layout}, true
}
