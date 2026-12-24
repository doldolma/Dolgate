package tailnet

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsconst"
	"tailscale.com/tsnet"
	"tailscale.com/types/empty"
	"tailscale.com/types/key"
)

// 붙고 나서 화면에 뭘 보여줄지는 전부 이 매핑에 달려 있다. 살아 있는 tailnet 없이는
// 검증할 수 없어서, 실기기에서 "연결됐는데 정보가 하나도 없다"로 발견됐다.
func TestStatusFromBackendCarriesTheAccountAndTailnet(t *testing.T) {
	state := &ipnstate.Status{
		BackendState:   ipn.Running.String(),
		CurrentTailnet: &ipnstate.TailnetStatus{Name: "acme-corp.com"},
		TailscaleIPs:   []netip.Addr{netip.MustParseAddr("100.101.102.103")},
		Self: &ipnstate.PeerStatus{
			UserID: tailcfg.UserID(7),
			// tsnet 은 끝에 점을 붙여 준다.
			DNSName: "dolgate-macbook.acme-corp.com.",
		},
		User: map[tailcfg.UserID]tailcfg.UserProfile{
			7: {ID: 7, LoginName: "dolma@acme-corp.com", DisplayName: "도영 허"},
		},
	}

	status := statusFromBackend(state, time.Now())

	if status.State != StateRunning {
		t.Errorf("State = %q, want running", status.State)
	}
	if status.TailnetName != "acme-corp.com" {
		t.Errorf("TailnetName = %q", status.TailnetName)
	}
	if status.LoginName != "dolma@acme-corp.com" {
		t.Errorf("LoginName = %q", status.LoginName)
	}
	if status.NodeName != "dolgate-macbook.acme-corp.com" {
		t.Errorf("NodeName = %q — the trailing dot must go", status.NodeName)
	}
	if status.NodeIP != "100.101.102.103" {
		t.Errorf("NodeIP = %q", status.NodeIP)
	}
}

// 아직 안 붙었으면 CurrentTailnet 이 nil 이고 Self 도 비어 있다. 그것 자체는 정상이다.
func TestStatusFromBackendBeforeConnecting(t *testing.T) {
	status := statusFromBackend(&ipnstate.Status{
		BackendState: ipn.NeedsLogin.String(),
		AuthURL:      "https://login.tailscale.com/a/abc",
	}, time.Now())

	if status.State != StateNeedsAuth {
		t.Errorf("State = %q, want needsAuth", status.State)
	}
	if status.AuthURL != "https://login.tailscale.com/a/abc" {
		t.Errorf("AuthURL = %q", status.AuthURL)
	}
	if status.TailnetName != "" || status.LoginName != "" || status.NodeName != "" || status.NodeIP != "" {
		t.Errorf("identity should be empty before connecting: %#v", status)
	}
}

// 계정 프로필이 안 실려 와도 나머지는 보여줄 수 있어야 한다.
func TestStatusFromBackendToleratesAMissingUserProfile(t *testing.T) {
	status := statusFromBackend(&ipnstate.Status{
		BackendState:   ipn.Running.String(),
		CurrentTailnet: &ipnstate.TailnetStatus{Name: "acme-corp.com"},
		Self:           &ipnstate.PeerStatus{UserID: tailcfg.UserID(7), DNSName: "node.acme-corp.com."},
	}, time.Now())

	if status.LoginName != "" {
		t.Errorf("LoginName = %q, want empty", status.LoginName)
	}
	if status.TailnetName != "acme-corp.com" || status.NodeName != "node.acme-corp.com" {
		t.Errorf("the rest should survive: %#v", status)
	}
}

func TestStatusFromBackendHandlesNil(t *testing.T) {
	if got := statusFromBackend(nil, time.Now()); got.State != StateStarting {
		t.Errorf("State = %q, want starting", got.State)
	}
}

// fakeLocalClient 는 백엔드 상태를 순서대로 돌려준다. 마지막 값은 계속 유지된다.
type fakeLocalClient struct {
	logins   int
	loginErr error
	mu       sync.Mutex
	states   []string
	calls    int
	err      error
	editCall int
	// registered 는 컨트롤 플레인이 이미 받아 준 노드인지다.
	registered bool
	// lastPrefs 는 마지막으로 요청한 prefs 다. 무엇을 켜 달라고 했는지까지 봐야 한다 — 호출
	// 횟수만 세면 켜는 항목이 빠져도 테스트가 통과한다.
	lastPrefs *ipn.MaskedPrefs
}

func (c *fakeLocalClient) StartLoginInteractive(ctx context.Context) error {
	c.logins++
	return c.loginErr
}

func (c *fakeLocalClient) EditPrefs(_ context.Context, prefs *ipn.MaskedPrefs) (*ipn.Prefs, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.editCall += 1
	c.lastPrefs = prefs
	return nil, nil
}

func (c *fakeLocalClient) prefs() *ipn.MaskedPrefs {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lastPrefs
}

func (c *fakeLocalClient) edits() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.editCall
}

func (c *fakeLocalClient) Status(context.Context) (*ipnstate.Status, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return nil, c.err
	}
	index := c.calls
	if index >= len(c.states) {
		index = len(c.states) - 1
	}
	c.calls += 1
	return &ipnstate.Status{BackendState: c.states[index], HaveNodeKey: c.registered}, nil
}

func (c *fakeLocalClient) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls
}

// 실기기에서 잡은 것: 첫 dial 이 "tsnet: backend in state NoState" 로 즉시 실패했다.
//
// Start 는 백엔드를 비동기로 띄우므로 돌아온 직후에는 아직 아무 상태도 없다. tsnet 의
// awaitRunning 은 NeedsLogin·Starting 만 기다리고 NoState 는 종료 상태로 보고 곧장 에러를
// 내므로, 상태가 나오기를 기다려 주지 않으면 자동 연결이 늘 그 창에서 깨진다.
func TestUpWaitsOutNoState(t *testing.T) {
	node := &tsnetNode{}
	client := &fakeLocalClient{states: []string{"NoState", "NoState", "Starting"}}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := node.awaitBackendReady(ctx, client); err != nil {
		t.Fatalf("awaitBackendReady() error = %v, want nil — NoState 는 기다려야 한다", err)
	}
	if got := client.count(); got < 3 {
		t.Errorf("Status() calls = %d, want at least 3 — 상태 전이를 따라가지 않았다", got)
	}
}

// Running 까지 기다리면 안 된다. 브라우저 로그인이 필요한 노드에서 이 함수가 인증이 끝날
// 때까지 갇히고, 그러면 설정 화면이 인증 URL 을 방출하지 못해 브라우저가 열리지 않는다 —
// 사용자에게는 "연결 중"에서 5 분째 멈춘 화면으로 보인다. 실제로 그렇게 깨졌다.
func TestUpDoesNotBlockOnAStateThatNeedsTheUser(t *testing.T) {
	for _, state := range []string{"NeedsLogin", "NeedsMachineAuth", "Starting", "Stopped"} {
		node := &tsnetNode{}
		client := &fakeLocalClient{states: []string{state}}

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := node.awaitBackendReady(ctx, client)
		cancel()

		if err != nil {
			t.Errorf("state %s: awaitBackendReady() error = %v, want nil — 여기서 붙들면 안 된다", state, err)
		}
		if got := client.count(); got != 1 {
			t.Errorf("state %s: Status() calls = %d, want 1", state, got)
		}
	}
}

// 백엔드가 영원히 NoState 면 예산이 끝나고 실패해야 한다. 무한정 기다리면 연결 시도가
// 걸린 채 남는다.
func TestUpFailsIfTheBackendNeverReports(t *testing.T) {
	node := &tsnetNode{}
	client := &fakeLocalClient{states: []string{"NoState"}}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()

	if err := node.awaitBackendReady(ctx, client); err == nil {
		t.Fatal("awaitBackendReady() error = nil, want a timeout")
	}
}

// auth key 를 쓰는 노드는 컨트롤 플레인이 키에 답할 때까지 NoState 에 머문다. 답 없는 서버를 시도 한도(3 분)까지
// 기다리지 않도록 여기에도 끝이 있다. 키가 없으면 사람의 로그인을 기다리는 길이라 예산을 그대로 쓴다.
func TestUpGivesUpWhenTheAuthKeyIsNotAnswered(t *testing.T) {
	original := AuthKeyAnswerGrace
	AuthKeyAnswerGrace = 30 * time.Millisecond
	t.Cleanup(func() { AuthKeyAnswerGrace = original })

	const key = "tskey-auth-kQ1w2e3r4t5CNTRL-a1b2c3d4e5f6g7h8i9j0"
	for _, testCase := range []struct {
		name       string
		key        string
		registered bool
		want       error
	}{
		{"처음 등록하는 노드", key, false, ErrAuthKeyUnanswered},
		{"키 없이 로그인하는 노드", "", false, context.DeadlineExceeded},
		// 이미 받아 준 노드는 키의 답을 기다리는 것이 아니다. 여기서 끊으면 느린 망에서 붙을 수 있던 것이 안 붙는다.
		{"이미 등록된 노드", key, true, context.DeadlineExceeded},
	} {
		node := &tsnetNode{server: &tsnet.Server{AuthKey: testCase.key}}
		client := &fakeLocalClient{states: []string{"NoState"}, registered: testCase.registered}
		ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
		err := node.awaitBackendReady(ctx, client)
		cancel()
		if !errors.Is(err, testCase.want) {
			t.Errorf("%s: err = %v, want %v", testCase.name, err, testCase.want)
		}
	}
}

// 실기기에서 잡은 것: 잘못된 auth key 로 연결하면 백엔드가 NoState 에 머문 채 로그인 실패만 버스로
// 알려, 등록 단계는 ✗ 인데 연결은 "연결 중" 에서 멈췄다. 기다려도 풀리지 않으니 곧바로 거부로 끝낸다.
func TestUpStopsWaitingWhenTheLoginIsRejected(t *testing.T) {
	const key = "tskey-auth-kQ1w2e3r4t5CNTRL-a1b2c3d4e5f6g7h8i9j0"
	// 서버는 키 전체가 아니라 그 일부만 돌려주기도 한다. 설정된 키를 알아야 가릴 수 있다.
	const keyID = "kQ1w2e3r4t5CNTRL"
	node := &tsnetNode{server: &tsnet.Server{AuthKey: key}}
	node.setBusLoginError("invalid key: API key " + keyID + " not valid")
	client := &fakeLocalClient{states: []string{"NoState"}}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := time.Now()
	err := node.awaitBackendReady(ctx, client)

	if !errors.Is(err, ErrLoginRejected) {
		t.Fatalf("awaitBackendReady() error = %v, want ErrLoginRejected", err)
	}
	if !strings.Contains(err.Error(), "invalid key") {
		t.Errorf("error = %q, want the reason the control plane gave", err)
	}
	// 키는 화면·로그로 올라가므로 가린다.
	if strings.Contains(err.Error(), keyID) {
		t.Errorf("error = %q, carries the auth key", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Errorf("took %v, want it to stop at once", elapsed)
	}
}

// 백엔드는 컨트롤 플레인이 거부한 것과 네트워크가 끊겨 닿지 못한 것을 같은 신호로 알린다. 앞엣것만 노드를 내릴
// 이유가 되므로 갈라야 한다 — 컨트롤 플레인이 준 말은 ErrMessage 로도 온다.
func TestLoginFailureTellsRefusalFromAnUnreachableServer(t *testing.T) {
	const refused = "invalid key: API key does not exist"
	const unreachable = "fetch control key: dial tcp: connection refused"
	const rateLimited = "node registration rate limited; will retry after 30s"
	for _, testCase := range []struct {
		name                     string
		loginError, backendError string
		want                     bool
	}{
		{"서버가 거부함", refused, refused, true},
		{"옛 Headscale 이 401 로 거부함", `register request: http 401: {"MachineAuthorized":false}`, "", true},
		{"403 으로 거부함", "register request: http 403: forbidden", "", true},
		{"서버에 닿지 못함", unreachable, "", false},
		{"서버가 잠깐 고장남", "register request: http 500: oops", "", false},
		{"요청이 잦으니 기다리라고 함", rateLimited, rateLimited, false},
		{"전에 받은 다른 말이 남아 있음", unreachable, refused, false},
		{"로그인은 실패하지 않음", "", refused, false},
	} {
		bus := busState{loginError: testCase.loginError, backendError: testCase.backendError}
		if got := mergeBusState(Status{}, bus, "").LoginRefused; got != testCase.want {
			t.Errorf("%s: LoginRefused = %v, want %v", testCase.name, got, testCase.want)
		}

		// 노드를 올리는 중에도 같은 판정이어야 한다.
		if testCase.loginError == "" {
			continue
		}
		node := &tsnetNode{}
		node.setBusLoginError(testCase.loginError)
		node.setBusErrMessage(testCase.backendError)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := node.awaitBackendReady(ctx, &fakeLocalClient{states: []string{"NoState"}})
		cancel()
		var failure *LoginFailure
		if !errors.As(err, &failure) || !errors.Is(err, ErrLoginRejected) {
			t.Fatalf("%s: err = %v, want LoginFailure", testCase.name, err)
		}
		if failure.Refused != testCase.want || failure.Reason != testCase.loginError {
			t.Errorf("%s: %+v, want Refused=%v", testCase.name, failure, testCase.want)
		}
	}
}

// 거부했다는 말은 실패 신호 바로 뒤에 온다. 그 사이에 읽었다고 닿지 못한 것으로 정하면 안 된다.
func TestUpWaitsForTheServersVerdictOnAFailedLogin(t *testing.T) {
	const reason = "invalid key: API key does not exist"
	node := &tsnetNode{}
	node.setBusLoginError(reason)
	go func() {
		time.Sleep(nodeStatusPollInterval / 3)
		node.setBusErrMessage(reason)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := node.awaitBackendReady(ctx, &fakeLocalClient{states: []string{"NoState"}})
	var failure *LoginFailure
	if !errors.As(err, &failure) || !failure.Refused {
		t.Fatalf("err = %v, want 거부로 확정된 실패", err)
	}
}

// 상태가 NoState 를 벗어났으면 여기서는 끝내지 않는다 — 거부 판정은 연결 직전 검사(BlockedReason)와
// 설정 화면이 한다. 이 함수가 더 엄해지면 인증을 기다려야 하는 설정 화면이 링크를 못 낸다.
func TestUpLeavesTheVerdictToTheGateOnceTheBackendReports(t *testing.T) {
	node := &tsnetNode{}
	node.setBusLoginError("invalid key: API key does not exist")
	client := &fakeLocalClient{states: []string{"NeedsLogin"}}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := node.awaitBackendReady(ctx, client); err != nil {
		t.Fatalf("awaitBackendReady() error = %v, want nil", err)
	}
}

// 빈 문자열도 "아직 보고 없음"이다. tsnet 이 상태를 채우기 전에 Status 가 돌아올 수 있다.
func TestBackendHasReportedTreatsEmptyAsNotYet(t *testing.T) {
	for _, notYet := range []string{"", "  ", "NoState"} {
		if backendHasReported(notYet) {
			t.Errorf("backendHasReported(%q) = true, want false", notYet)
		}
	}
	for _, reported := range []string{"NeedsLogin", "Starting", "Running", "Stopped"} {
		if !backendHasReported(reported) {
			t.Errorf("backendHasReported(%q) = false, want true", reported)
		}
	}
}

// 켜기와 기다리기는 함께 있어야 한다. 예전에는 WantRunning 만 켜고 곧바로 dial 로 넘어가서,
// 자동 연결이 늘 "backend in state NoState" 로 깨졌다.
func TestBringUpTurnsOnAndThenWaits(t *testing.T) {
	node := &tsnetNode{}
	client := &fakeLocalClient{states: []string{"NoState", "Starting"}}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := node.bringUp(ctx, client); err != nil {
		t.Fatalf("bringUp() error = %v", err)
	}
	if got := client.edits(); got != 1 {
		t.Errorf("EditPrefs calls = %d, want 1 — WantRunning 을 켜지 않았다", got)
	}
	if got := client.count(); got < 2 {
		t.Errorf("Status() calls = %d, want at least 2 — 올라오기를 기다리지 않았다", got)
	}

	prefs := client.prefs()
	if prefs == nil {
		t.Fatal("prefs 를 요청하지 않았다")
	}
	if !prefs.WantRunningSet || !prefs.WantRunning {
		t.Errorf("WantRunning 을 켜지 않았다: %#v", prefs)
	}
}

// 서브넷 라우터 뒤의 호스트로도 연결해야 한다.
//
// 이것이 없으면 tailnet 안의 기기만 닿는다 — 사내 10.x 같은 대역은 PeerForIP 조회가 실패해서
// 로컬 시스템 dialer 로 떨어지고, 그 대역을 지금 붙어 있는 랜에서 찾다가 timeout 난다.
//
// 마스크까지 본다. 값만 켜고 마스크를 빼면 EditPrefs 가 그 항목을 무시하므로 조용히 아무 일도
// 일어나지 않는다.
func TestBringUpAcceptsSubnetRoutes(t *testing.T) {
	node := &tsnetNode{}
	client := &fakeLocalClient{states: []string{"Starting"}}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := node.bringUp(ctx, client); err != nil {
		t.Fatalf("bringUp() error = %v", err)
	}

	prefs := client.prefs()
	if prefs == nil {
		t.Fatal("prefs 를 요청하지 않았다")
	}
	if !prefs.RouteAllSet {
		t.Error("RouteAll 마스크가 빠졌다 — EditPrefs 가 값을 무시한다")
	}
	if !prefs.RouteAll {
		t.Error("RouteAll 을 켜지 않았다 — 서브넷 라우터 뒤 호스트에 닿지 못한다")
	}
}

// 인증 링크는 상태에 안 실리고 버스로만 오는 경로가 있다(만료된 노드의 재인증). 그것을
// 갈무리하지 않으면 화면이 "링크를 받는 중" 에서 영원히 갇힌다.
func TestBusNotifyCapturesTheAuthURL(t *testing.T) {
	node := &tsnetNode{}
	url := "https://login.tailscale.com/a/abc123"

	node.applyNotify(&ipn.Notify{BrowseToURL: &url})

	if got := node.busAuthURLValue(); got != url {
		t.Fatalf("busAuthURL = %q, want %q", got, url)
	}
}

// 붙은 뒤에는 링크를 버려야 한다. 남겨 두면 이미 연결된 노드에 대해 낡은 링크를 계속 보고해서
// 화면이 인증을 다시 요구하는 것처럼 보인다.
func TestBusNotifyDropsTheAuthURLOnceLoggedIn(t *testing.T) {
	url := "https://login.tailscale.com/a/abc123"
	running := ipn.Running

	for _, tc := range []struct {
		name   string
		notify *ipn.Notify
	}{
		{"login finished", &ipn.Notify{LoginFinished: &empty.Message{}}},
		{"state running", &ipn.Notify{State: &running}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			node := &tsnetNode{}
			node.applyNotify(&ipn.Notify{BrowseToURL: &url})
			node.applyNotify(tc.notify)

			if got := node.busAuthURLValue(); got != "" {
				t.Fatalf("busAuthURL = %q, want empty", got)
			}
		})
	}
}

// 관계없는 알림은 링크를 건드리지 않아야 한다 — 사용자가 브라우저에서 로그인하는 동안 다른
// 알림이 계속 오는데, 그때 링크가 지워지면 누를 것이 사라진다.
func TestBusNotifyKeepsTheAuthURLWhileWaiting(t *testing.T) {
	node := &tsnetNode{}
	url := "https://login.tailscale.com/a/abc123"
	starting := ipn.Starting

	node.applyNotify(&ipn.Notify{BrowseToURL: &url})
	node.applyNotify(&ipn.Notify{State: &starting})
	node.applyNotify(&ipn.Notify{})

	if got := node.busAuthURLValue(); got != url {
		t.Fatalf("busAuthURL = %q, want it kept as %q", got, url)
	}
}

// 로그인이 거부된 사실은 버스로만 온다.
//
// 잘못된 auth key 를 넣으면 상태는 needsAuth + 링크 없음인데, 그것은 링크를 기다리는 것과 똑같다.
// 실측(v1.102.0)에서 정상 대기 중에는 이 경고가 아예 오지 않고, 키가 거부되면 2~3 초 안에 온다 —
// 그래서 이 신호가 둘을 가르는 유일한 값이다.
//
// 코드로 잡고 이유는 Args 에서 꺼낸다. 화면에 뜨는 영어 문장(Text)을 파싱하면 tailscale 문구가
// 바뀔 때 조용히 깨진다.
func TestBusNotifyCapturesTheLoginError(t *testing.T) {
	node := &tsnetNode{}

	node.applyNotify(&ipn.Notify{Health: &health.State{
		Warnings: map[health.WarnableCode]health.UnhealthyState{
			tsconst.HealthWarnableLoginState: {
				WarnableCode: tsconst.HealthWarnableLoginState,
				Text:         "You are logged out. The last login error was: invalid key",
				Args:         health.Args{health.ArgError: "invalid key: unable to validate API key"},
			},
		},
	}})

	if got := node.busLoginErrorValue(); got != "invalid key: unable to validate API key" {
		t.Fatalf("busLoginError = %q — Args 의 원인을 꺼내지 못했다", got)
	}
}

// 경고가 사라지면 함께 지운다. 버스는 매번 현재 경고 전체를 주므로 없는 것이 곧 정상이라는 뜻이다.
// 남겨 두면 로그인에 성공한 뒤에도 실패로 보고해서, 붙었는데 못 붙은 화면이 된다.
func TestBusNotifyClearsTheLoginErrorWhenHealthy(t *testing.T) {
	node := &tsnetNode{}
	node.setBusLoginError("invalid key: unable to validate API key")

	node.applyNotify(&ipn.Notify{Health: &health.State{}})

	if got := node.busLoginErrorValue(); got != "" {
		t.Fatalf("busLoginError = %q, want empty", got)
	}
}

// 컨트롤 플레인이 요청을 거부한 이유가 이 경로로만 오는 경우가 있다. 예전에는 알림을 받고도
// "뭔가 변했다" 로만 쓰고 내용을 버려서, 화면이 이유를 말할 수 없었다.
func TestBusNotifyCapturesTheBackendError(t *testing.T) {
	node := &tsnetNode{}
	message := "invalid key: unable to validate API key"

	node.applyNotify(&ipn.Notify{ErrMessage: &message})

	if got := node.busErrMessageValue(); got != message {
		t.Fatalf("busErrMessage = %q, want %q", got, message)
	}
}

func TestBusNotifyDistinguishesADeletedNodeFromAnOfflineNode(t *testing.T) {
	node := &tsnetNode{}
	node.applyNotify(&ipn.Notify{ControlError: &ipn.ControlError{
		Kind:       ipn.ControlErrorNodeNotFound,
		StatusCode: 400,
		Message:    "initial fetch failed 400: node not found",
	}})

	identityInvalid, message := node.busControlErrorValue()
	if !identityInvalid {
		t.Fatal("node-not-found control error did not mark the identity invalid")
	}
	if message == "" {
		t.Fatal("structured control error message was dropped")
	}

	status := mergeBusState(Status{State: StateRunning}, busState{
		identityInvalid: identityInvalid,
		controlError:    message,
	}, "")
	if !status.IdentityInvalid {
		t.Fatal("IdentityInvalid was not carried into Status")
	}
	if status.BackendError != message {
		t.Fatalf("BackendError = %q, want %q", status.BackendError, message)
	}

	// A successful map poll sends an empty structured error to clear the incident.
	node.applyNotify(&ipn.Notify{ControlError: new(ipn.ControlError)})
	identityInvalid, message = node.busControlErrorValue()
	if identityInvalid || message != "" {
		t.Fatalf("cleared control error remained: invalid=%v message=%q", identityInvalid, message)
	}
}

// 붙으면 지나간 오류를 버린다. 남겨 두면 멀쩡한 노드를 문제 있는 것으로 그린다.
func TestBusNotifyClearsTheBackendErrorOnceConnected(t *testing.T) {
	message := "invalid key: unable to validate API key"
	running := ipn.Running

	for _, tc := range []struct {
		name   string
		notify *ipn.Notify
	}{
		{"login finished", &ipn.Notify{LoginFinished: &empty.Message{}}},
		{"state running", &ipn.Notify{State: &running}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			node := &tsnetNode{}
			node.applyNotify(&ipn.Notify{ErrMessage: &message})
			node.applyNotify(tc.notify)

			if got := node.busErrMessageValue(); got != "" {
				t.Fatalf("busErrMessage = %q, want empty", got)
			}
		})
	}
}

// 다른 경고(기동 중 등)는 로그인 실패가 아니다. 그것으로 실패를 내면 정상 연결이 시작하자마자
// 끊긴다 — 실측에서 warming-up 이 login-state 와 같이 오는 구간이 있었다.
func TestBusNotifyIgnoresUnrelatedHealthWarnings(t *testing.T) {
	node := &tsnetNode{}

	node.applyNotify(&ipn.Notify{Health: &health.State{
		Warnings: map[health.WarnableCode]health.UnhealthyState{
			"warming-up": {Text: "Tailscale is starting. Please wait."},
		},
	}})

	if got := node.busLoginErrorValue(); got != "" {
		t.Fatalf("busLoginError = %q, want empty", got)
	}
}

// 경로 판정의 기준은 CurAddr 이다. Relay 는 직결이어도 폴백으로 남아 채워지므로, 그것만
// 보고 릴레이라고 판단하면 직결인 연결을 릴레이로 표시하게 된다.
func TestPeersFromBackendJudgesDirectByCurAddr(t *testing.T) {
	state := &ipnstate.Status{
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			key.NewNode().Public(): {
				HostName: "agt-1",
				DNSName:  "agt-1.example.ts.net.",
				CurAddr:  "100.64.0.9:41641",
				Relay:    "sel",
				RxBytes:  4096,
			},
			key.NewNode().Public(): {
				HostName: "agt-2",
				DNSName:  "agt-2.example.ts.net.",
				CurAddr:  "",
				Relay:    "sel",
			},
		},
	}

	peers := peersFromBackend(state)
	if len(peers) != 2 {
		t.Fatalf("peersFromBackend() = %d peers, want 2", len(peers))
	}

	// DNSName 순으로 정렬된다 — 폴링마다 목록이 뒤바뀌면 화면에서 읽을 수 없다.
	if peers[0].HostName != "agt-1" || peers[1].HostName != "agt-2" {
		t.Fatalf("peers not sorted by DNS name: %+v", peers)
	}
	if !peers[0].Direct {
		t.Error("peer with a CurAddr should be direct")
	}
	if peers[1].Direct {
		t.Error("peer without a CurAddr is relayed, even though Relay is set on both")
	}
	// FQDN 의 끝점은 떼어 둔다. 호스트 레코드의 주소와 그대로 맞춰야 한다.
	if peers[0].DNSName != "agt-1.example.ts.net" {
		t.Errorf("DNSName = %q, want the trailing dot stripped", peers[0].DNSName)
	}
	if peers[0].RxBytes != 4096 {
		t.Errorf("RxBytes = %d, want 4096", peers[0].RxBytes)
	}
}

// 컨트롤 플레인에서 노드를 만료시켜도 Self.Expired 는 실측에서 켜지지 않았다. 그래서 키 만료
// 시각도 같이 보는데, 그 판정이 실제로 "만료" 로 이어지는지가 여기서 지켜지는 것이다 —
// 화면은 이 값이 확실할 때만 만료라고 단정하고, 아니면 확인할 곳만 알린다.
func TestStatusFromBackendTreatsAPastKeyExpiryAsExpired(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)

	status := statusFromBackend(&ipnstate.Status{
		BackendState: ipn.Running.String(),
		Self:         &ipnstate.PeerStatus{Expired: false, KeyExpiry: &past},
	}, now)

	if !status.Expired {
		t.Error("a key expiry in the past means the registration is expired")
	}
}

// 반대 방향으로는 절대 켜지지 않아야 한다. 멀쩡한 노드를 만료라고 쓰면, 사용자는 있지도 않은
// 재인증을 하러 간다.
func TestStatusFromBackendKeepsAValidKeyUnexpired(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	future := now.Add(180 * 24 * time.Hour)
	zero := time.Time{}

	for name, self := range map[string]*ipnstate.PeerStatus{
		"expiry in the future": {KeyExpiry: &future},
		"expiry unknown":       {KeyExpiry: nil},
		// 모르는 값이 제로로 올 수도 있다. 그것을 "1년 0월 0일에 만료" 로 읽으면 모든 노드가
		// 만료가 된다.
		"expiry zero": {KeyExpiry: &zero},
	} {
		t.Run(name, func(t *testing.T) {
			status := statusFromBackend(&ipnstate.Status{
				BackendState: ipn.Running.String(),
				Self:         self,
			}, now)

			if status.Expired {
				t.Errorf("%s must not read as expired", name)
			}
		})
	}
}

// 백엔드가 만료라고 말하면 키 만료 시각과 무관하게 만료다.
func TestStatusFromBackendKeepsBackendExpiredFlag(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	future := now.Add(time.Hour)

	status := statusFromBackend(&ipnstate.Status{
		BackendState: ipn.Running.String(),
		Self:         &ipnstate.PeerStatus{Expired: true, KeyExpiry: &future},
	}, now)

	if !status.Expired {
		t.Error("Self.Expired must survive")
	}
}

// tsnet 의 Start 는 ctx 를 받지 않고, 네트워크가 없으면 돌아오지 않는다. 그것을 그대로 기다리면
// 사용자가 취소를 눌러도 아무 일이 없다 — 취소는 ctx 를 끊는데 그 호출은 그것을 보지 못한다.
func TestStartWithCancelGivesUpWhenCancelled(t *testing.T) {
	blocked := make(chan struct{})
	t.Cleanup(func() { close(blocked) })

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- startWithCancel(ctx, func() error {
			<-blocked // 네트워크가 없어 돌아오지 않는 Start 를 흉내낸다.
			return nil
		})
	}()

	cancel()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("err = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("취소했는데 돌아오지 않았다 — 네트워크가 없으면 여기서 영원히 갇힌다")
	}
}

// 평소에는 기동 결과를 그대로 돌려줘야 한다. 취소 처리를 붙이면서 성공·실패를 삼키면 안 된다.
func TestStartWithCancelPassesTheResultThrough(t *testing.T) {
	if err := startWithCancel(context.Background(), func() error { return nil }); err != nil {
		t.Errorf("err = %v, want nil", err)
	}

	failure := errors.New("no network interfaces")
	err := startWithCancel(context.Background(), func() error { return failure })
	if !errors.Is(err, failure) {
		t.Errorf("err = %v, want it to wrap the start failure", err)
	}
}

// fakeLogoutClient 는 저장된 등록을 로그아웃할 때 백엔드가 보고하는 상태 순서를 흉내 낸다.
type fakeLogoutClient struct {
	states  []string
	calls   int
	logouts int
}

func (c *fakeLogoutClient) Status(context.Context) (*ipnstate.Status, error) {
	index := c.calls
	if index >= len(c.states) {
		index = len(c.states) - 1
	}
	c.calls += 1
	return &ipnstate.Status{BackendState: c.states[index]}, nil
}

func (c *fakeLogoutClient) Logout(context.Context) error {
	c.logouts += 1
	return nil
}

// 지난 실행의 등록으로 기동한 노드는 백엔드가 상태를 내놓은 뒤에 로그아웃해야 컨트롤 플레인에 닿는다.
func TestLogoutSavedRegistrationWaitsForTheBackend(t *testing.T) {
	client := &fakeLogoutClient{states: []string{"NoState", "NoState", "Starting"}}

	if err := logoutSavedRegistration(context.Background(), client); err != nil {
		t.Fatalf("logout: %v", err)
	}
	if client.logouts != 1 {
		t.Errorf("logouts = %d, want 1", client.logouts)
	}
	if client.calls != 3 {
		t.Errorf("status was read %d times, want 3 (until the backend reported)", client.calls)
	}
}

// 로그인이 필요한 상태면 컨트롤 플레인에 지울 노드가 없다. 로그아웃하지 않는다.
func TestLogoutSavedRegistrationSkipsWhenNotRegistered(t *testing.T) {
	client := &fakeLogoutClient{states: []string{"NoState", "NeedsLogin"}}

	if err := logoutSavedRegistration(context.Background(), client); err != nil {
		t.Fatalf("logout: %v", err)
	}
	if client.logouts != 0 {
		t.Errorf("logged out a node that was never registered (%d)", client.logouts)
	}
}

// 상태 파일이 없거나 비었으면 이 tailnet 은 이 기기에서 등록된 적이 없다.
func TestHasSavedStateLooksForTheStateFile(t *testing.T) {
	dir := t.TempDir()
	if hasSavedState(dir) {
		t.Fatal("an empty directory has no saved state")
	}
	if err := os.WriteFile(filepath.Join(dir, "tailscaled.state"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if hasSavedState(dir) {
		t.Fatal("an empty state file is not a saved registration")
	}
	if err := os.WriteFile(filepath.Join(dir, "tailscaled.state"), []byte(`{"_profiles":"x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !hasSavedState(dir) {
		t.Fatal("a written state file is a saved registration")
	}
}
