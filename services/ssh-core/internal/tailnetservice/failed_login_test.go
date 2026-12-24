package tailnetservice

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/tailnet"
	"dolssh/services/ssh-core/pkg/coretypes"
)

const rejectedReason = "invalid key: API key does not exist"

// loginFixture 는 노드를 만드는 순서대로 다른 노드를 내주고, 나간 상태를 요청별로 모은다.
type loginFixture struct {
	*Service
	mu     sync.Mutex
	built  int
	events map[string][]coretypes.TailnetStatusPayload
}

func newLoginFixture(t *testing.T, node func(n int) tailnet.Node) *loginFixture {
	t.Helper()
	fixture := &loginFixture{events: map[string][]coretypes.TailnetStatusPayload{}}
	instance := &Service{emitEvent: func(event coretypes.Event) {
		payload, ok := event.Payload.(coretypes.TailnetStatusPayload)
		if !ok {
			return
		}
		fixture.mu.Lock()
		defer fixture.mu.Unlock()
		fixture.events[event.RequestID] = append(fixture.events[event.RequestID], payload)
	}}
	instance.tailnetConfigs = newTailnetConfigs(t.TempDir())
	instance.tailnetTests = newTailnetTests()
	instance.tailnets = tailnet.NewRegistry(func(string) (tailnet.Node, error) {
		fixture.mu.Lock()
		fixture.built += 1
		n := fixture.built
		fixture.mu.Unlock()
		return node(n), nil
	}, tailnet.Options{})
	t.Cleanup(func() { _ = instance.tailnets.Close() })
	fixture.Service = instance
	return fixture
}

func (f *loginFixture) builds() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.built
}

func (f *loginFixture) last(t *testing.T, requestID string) coretypes.TailnetStatusPayload {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	events := f.events[requestID]
	if len(events) == 0 {
		t.Fatalf("요청 %q 에 나간 상태가 없다", requestID)
	}
	return events[len(events)-1]
}

func (f *loginFixture) gone(t *testing.T) {
	t.Helper()
	if _, ok := f.tailnets.StatusOf(context.Background(), "corp"); ok {
		t.Error("노드가 남아 있다 — 30 분 동안 같은 키로 로그인을 되풀이한다")
	}
}

func (f *loginFixture) test(requestID string, key string, limit time.Duration) error {
	return f.TailnetTest(requestID, coretypes.TailnetTestPayload{
		Config:    coretypes.TailnetConfigPayload{ID: "corp", AuthKey: key},
		TimeoutMs: int(limit.Milliseconds()),
	})
}

func shortAnswerGrace(t *testing.T, grace time.Duration) {
	t.Helper()
	original := tailnet.AuthKeyAnswerGrace
	tailnet.AuthKeyAnswerGrace = grace
	t.Cleanup(func() { tailnet.AuthKeyAnswerGrace = original })
}

func assertRejected(t *testing.T, status coretypes.TailnetStatusPayload) {
	t.Helper()
	// 노드를 내린 뒤에는 상태를 다시 읽을 곳이 없다. 화면이 거부된 것을 아는 길은 이 마지막 상태뿐이다.
	if status.LoginError != rejectedReason {
		t.Errorf("loginError = %q, want %q", status.LoginError, rejectedReason)
	}
	if status.State != string(tailnet.StateStopped) || status.Error == "" {
		t.Errorf("끝을 알리지 않았다: %+v", status)
	}
	if status.Attempting || status.Cancelled {
		t.Errorf("거부됐는데 진행 중이거나 취소된 것으로 나갔다: %+v", status)
	}
	if !status.UsesAuthKey {
		t.Error("auth key 를 쓰는 tailnet 이라는 표시가 빠졌다")
	}
}

// 틀린 키는 다시 보내도 맞아지지 않는다. 노드를 남기면 백엔드가 유휴 유예(30 분) 동안 같은 키로 로그인을
// 되풀이하고, 그것이 새 시도와 겹치면 컨트롤 플레인이 답하지 않아 새 시도가 멈춘다.
func TestTailnetTestDropsTheNodeWhenTheLoginIsRejected(t *testing.T) {
	cases := map[string]func() *countingNode{
		"상태로 알게 된 거부": func() *countingNode {
			return &countingNode{status: tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: rejectedReason, LoginRefused: true}}
		},
		"올리는 중에 알게 된 거부": func() *countingNode {
			return &countingNode{upErr: &tailnet.LoginFailure{Reason: rejectedReason, Refused: true}}
		},
	}
	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			node := build()
			fixture := newLoginFixture(t, func(int) tailnet.Node { return node })

			err := fixture.test("req-1", "wrong", 5*time.Second)
			if !errors.Is(err, ErrTailnetLoginRejected) {
				t.Fatalf("err = %v, want ErrTailnetLoginRejected", err)
			}
			if node.closes != 1 {
				t.Errorf("closes = %d, want 1", node.closes)
			}
			fixture.gone(t)
			assertRejected(t, fixture.last(t, "req-1"))
		})
	}
}

// 설정 화면의 시험을 거치지 않고 바로 붙는 길(호스트 연결, 포워딩)도 같은 노드를 남기면 안 된다.
func TestTailnetDialDropsTheNodeWhenTheLoginIsRejected(t *testing.T) {
	paths := map[string]func(*loginFixture) error{
		"호스트 연결": func(f *loginFixture) error {
			dial, err := f.tailnetDial(TailnetRoute{ID: "corp"})
			if err != nil {
				return err
			}
			_, err = dial(context.Background(), "tcp", "server:22")
			return err
		},
		"포워딩 준비": func(f *loginFixture) error {
			return f.prepareRoute(context.Background(), TailnetRoute{ID: "corp"})
		},
	}
	nodes := map[string]func() *dialNode{
		"상태로": func() *dialNode {
			return &dialNode{status: tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: rejectedReason, LoginRefused: true}}
		},
		"올리는 중에": func() *dialNode {
			return &dialNode{upErr: &tailnet.LoginFailure{Reason: rejectedReason, Refused: true}}
		},
	}
	for path, connect := range paths {
		for when, build := range nodes {
			t.Run(path+" "+when, func(t *testing.T) {
				node := build()
				fixture := newLoginFixture(t, func(int) tailnet.Node { return node })
				fixture.tailnetConfigs.set(coretypes.TailnetConfigPayload{ID: "corp", AuthKey: "wrong"})

				if err := connect(fixture); !errors.Is(err, ErrTailnetLoginRejected) {
					t.Fatalf("err = %v, want ErrTailnetLoginRejected", err)
				}
				if node.closes != 1 {
					t.Errorf("closes = %d, want 1", node.closes)
				}
				fixture.gone(t)
				// 요청에 딸린 상태가 아니라 모두에게 알린다 — 이 길에는 상태를 기다리는 요청이 없다.
				assertRejected(t, fixture.last(t, ""))
			})
		}
	}
}

// 네트워크가 잠깐 끊겨 컨트롤 플레인에 닿지 못한 것도 백엔드는 로그인 실패로 알린다. 그때 노드를 내리면 네트워크가
// 돌아와도 다시 붙일 사람이 없다 — 살려 두면 백엔드가 스스로 붙는다. 시도는 이유를 들고 바로 끝난다.
func TestAnUnreachableServerDoesNotDropTheNode(t *testing.T) {
	const reason = "fetch control key: dial tcp: connection refused"
	for _, key := range []string{"key", ""} {
		nodes := map[string]*countingNode{
			"상태로":    {status: tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: reason}},
			"올리는 중에": {upErr: &tailnet.LoginFailure{Reason: reason}},
		}
		for when, node := range nodes {
			t.Run(when+" 키="+key, func(t *testing.T) {
				fixture := newLoginFixture(t, func(int) tailnet.Node { return node })

				started := time.Now()
				err := fixture.test("req-1", key, 20*time.Second)
				if err == nil || !strings.Contains(err.Error(), reason) {
					t.Fatalf("err = %v, want 닿지 못한 이유", err)
				}
				if elapsed := time.Since(started); elapsed > 5*time.Second {
					t.Errorf("%.1fs 걸렸다 — 이유를 아는데 기다렸다", elapsed.Seconds())
				}
				if node.closes != 0 {
					t.Errorf("closes = %d, want 0", node.closes)
				}
				if _, ok := fixture.tailnets.StatusOf(context.Background(), "corp"); !ok {
					t.Error("노드를 내렸다 — 네트워크가 돌아와도 다시 붙지 않는다")
				}
				// 거부가 아니다. 이 값이 실린 채 stopped 로 나가면 화면은 자동 재연결을 멈춘다.
				if last := fixture.last(t, "req-1"); last.LoginError != "" {
					t.Errorf("loginError = %q, want 빈 값", last.LoginError)
				}
			})
		}
	}
}

// 호스트 연결도 같다.
func TestTailnetDialKeepsTheNodeWhenTheServerIsUnreachable(t *testing.T) {
	node := &dialNode{status: tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: "connection refused"}}
	fixture := newLoginFixture(t, func(int) tailnet.Node { return node })
	fixture.tailnetConfigs.set(coretypes.TailnetConfigPayload{ID: "corp", AuthKey: "right"})

	dial, _ := fixture.tailnetDial(TailnetRoute{ID: "corp"})
	if _, err := dial(context.Background(), "tcp", "server:22"); err == nil {
		t.Fatal("dial() error = nil")
	}
	if err := fixture.prepareRoute(context.Background(), TailnetRoute{ID: "corp"}); err == nil {
		t.Fatal("prepareRoute() error = nil")
	}
	if node.closes != 0 {
		t.Errorf("closes = %d — 닿지 못했다고 tailnet 을 내렸다", node.closes)
	}
}

// 거부했다는 말은 실패 신호 바로 뒤에 온다. 그 사이에 읽었다고 닿지 못한 것으로 정하면, 틀린 키로 로그인을 되풀이하는
// 노드가 남는다.
func TestTailnetTestWaitsForTheServersVerdictOnAFailedLogin(t *testing.T) {
	failed := tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: rejectedReason}
	node := &countingNode{status: failed}
	fixture := newLoginFixture(t, func(int) tailnet.Node { return node })

	done := make(chan error, 1)
	go func() { done <- fixture.test("req-1", "wrong", 10*time.Second) }()
	waitUntil(t, func() bool {
		fixture.mu.Lock()
		defer fixture.mu.Unlock()
		return len(fixture.events["req-1"]) > 0
	})
	failed.LoginRefused = true
	node.setStatus(failed)

	if err := <-done; !errors.Is(err, ErrTailnetLoginRejected) {
		t.Fatalf("err = %v, want ErrTailnetLoginRejected", err)
	}
	if node.closes != 1 {
		t.Errorf("closes = %d, want 1", node.closes)
	}
	assertRejected(t, fixture.last(t, "req-1"))
}

// 로그인과 상관없는 실패로는 내리지 않는다. 다른 세션이 쓰는 노드다.
func TestTailnetDialKeepsTheNodeWhenTheTargetIsUnreachable(t *testing.T) {
	node := &dialNode{dialErr: errors.New("connection refused")}
	fixture := newLoginFixture(t, func(int) tailnet.Node { return node })
	fixture.tailnetConfigs.set(coretypes.TailnetConfigPayload{ID: "corp", AuthKey: "right"})

	dial, _ := fixture.tailnetDial(TailnetRoute{ID: "corp"})
	if _, err := dial(context.Background(), "tcp", "server:22"); err == nil {
		t.Fatal("dial() error = nil")
	}
	if node.closes != 0 {
		t.Errorf("closes = %d — 대상에 못 닿았다고 tailnet 을 내렸다", node.closes)
	}
}

// 같은 tailnet 을 함께 기다리던 요청도 거부된 이유를 받는다. 노드가 사라진 것만 보고 답하면 "취소됨" 이 되어,
// 사용자는 자기가 누르지도 않은 취소를 보게 된다.
func TestTailnetTestTellsJoinedRequestsWhyTheLoginFailed(t *testing.T) {
	node := &countingNode{status: tailnet.Status{State: tailnet.StateNeedsAuth}}
	fixture := newLoginFixture(t, func(int) tailnet.Node { return node })

	errs := make(chan error, 2)
	go func() { errs <- fixture.test("first", "wrong", 10*time.Second) }()
	waitUntil(t, func() bool { return fixture.tailnetTests.active("corp") })
	go func() { errs <- fixture.test("second", "wrong", 10*time.Second) }()
	waitUntil(t, func() bool { return fixture.tailnets.Leases("corp") == 2 })

	node.setStatus(tailnet.Status{State: tailnet.StateNeedsAuth, LoginError: rejectedReason, LoginRefused: true})
	for range 2 {
		if err := <-errs; !errors.Is(err, ErrTailnetLoginRejected) {
			t.Errorf("err = %v, want ErrTailnetLoginRejected", err)
		}
	}
	assertRejected(t, fixture.last(t, "first"))
	assertRejected(t, fixture.last(t, "second"))
}

// 답이 없으면 한 번만 다시 묻고 끝낸다. 한도(3 분)까지 기다려도 사람이 할 일이 없다.
func TestTailnetTestAsksOnceMoreWhenTheAuthKeyIsNotAnswered(t *testing.T) {
	silent := map[string]func() *countingNode{
		"로그인을 기다리며 답이 없음": func() *countingNode {
			return &countingNode{status: tailnet.Status{State: tailnet.StateNeedsAuth}}
		},
		"올리는 중에 답이 없음": func() *countingNode {
			return &countingNode{upErr: tailnet.ErrAuthKeyUnanswered}
		},
	}
	for name, build := range silent {
		t.Run(name, func(t *testing.T) {
			shortAnswerGrace(t, 10*time.Millisecond)
			fixture := newLoginFixture(t, func(int) tailnet.Node { return build() })

			started := time.Now()
			err := fixture.test("req-1", "key", 20*time.Second)
			if !errors.Is(err, ErrTailnetAuthKeyUnanswered) {
				t.Fatalf("err = %v, want ErrTailnetAuthKeyUnanswered", err)
			}
			if elapsed := time.Since(started); elapsed > 5*time.Second {
				t.Errorf("%.1fs 걸렸다 — 한도까지 기다렸다", elapsed.Seconds())
			}
			if built := fixture.builds(); built != 2 {
				t.Errorf("built = %d, want 2 — 처음과, 다시 묻는 한 번", built)
			}
			fixture.gone(t)
			last := fixture.last(t, "req-1")
			if last.Error == "" || last.State != string(tailnet.StateStopped) {
				t.Errorf("끝을 알리지 않았다: %+v", last)
			}
			// 거부된 것이 아니다. 키를 고치라고 말하면 안 된다.
			if last.LoginError != "" {
				t.Errorf("loginError = %q, want 빈 값", last.LoginError)
			}
		})
	}
}

// 다시 물어서 답이 오면 그대로 붙는다. 이것이 다시 묻는 이유다.
func TestTailnetTestConnectsWhenTheSecondAskIsAnswered(t *testing.T) {
	first := map[string]*countingNode{
		"로그인을 기다리며 답이 없음": {status: tailnet.Status{State: tailnet.StateNeedsAuth}},
		"올리는 중에 답이 없음":    {upErr: tailnet.ErrAuthKeyUnanswered},
	}
	for name, silent := range first {
		t.Run(name, func(t *testing.T) {
			shortAnswerGrace(t, 10*time.Millisecond)
			answered := &countingNode{status: tailnet.Status{State: tailnet.StateRunning, Online: true}}
			fixture := newLoginFixture(t, func(n int) tailnet.Node {
				if n == 1 {
					return silent
				}
				return answered
			})

			if err := fixture.test("req-1", "key", 20*time.Second); err != nil {
				t.Fatalf("err = %v, want nil", err)
			}
			if silent.closes != 1 || answered.closes != 0 {
				t.Errorf("closes = (%d, %d), want (1, 0)", silent.closes, answered.closes)
			}
			if !fixture.last(t, "req-1").Ready {
				t.Error("붙었다고 알리지 않았다")
			}
		})
	}
}

// 다른 연결이 그 노드를 붙들고 있으면 다시 세울 수 없다. 그래도 답 없는 서버를 한도까지 기다리지 않는다.
func TestTailnetTestEndsEvenWhenTheNodeCannotBeRebuilt(t *testing.T) {
	silent := map[string]*countingNode{
		"로그인을 기다리며 답이 없음": {status: tailnet.Status{State: tailnet.StateNeedsAuth}},
		"올리는 중에 답이 없음":    {upErr: tailnet.ErrAuthKeyUnanswered},
	}
	for name, node := range silent {
		t.Run(name, func(t *testing.T) {
			shortAnswerGrace(t, 10*time.Millisecond)
			fixture := newLoginFixture(t, func(int) tailnet.Node { return node })
			fixture.tailnetConfigs.set(coretypes.TailnetConfigPayload{ID: "corp", AuthKey: "key"})
			held, err := fixture.tailnets.Acquire("corp")
			if err != nil {
				t.Fatalf("Acquire() error = %v", err)
			}
			defer held.Release()

			started := time.Now()
			if err := fixture.test("req-1", "key", 20*time.Second); !errors.Is(err, ErrTailnetAuthKeyUnanswered) {
				t.Fatalf("err = %v, want ErrTailnetAuthKeyUnanswered", err)
			}
			if elapsed := time.Since(started); elapsed > 5*time.Second {
				t.Errorf("%.1fs 걸렸다 — 한도까지 기다렸다", elapsed.Seconds())
			}
			fixture.gone(t)
		})
	}
}

// 짧은 한도는 답이 오기 전까지만이다. 사람이나 관리자를 기다리는 동안 끊으면 로그인할 수 없다.
func TestTheAuthKeyLimitDoesNotCutHumanWaits(t *testing.T) {
	cases := map[string]struct {
		key    string
		status tailnet.Status
	}{
		"키가 있어도 로그인 링크가 왔음": {"key", tailnet.Status{State: tailnet.StateNeedsAuth, AuthURL: "https://login"}},
		"관리자 승인 대기":         {"key", tailnet.Status{State: tailnet.StateNeedsApproval}},
		"키를 받아 접속하는 중":      {"key", tailnet.Status{State: tailnet.StateStarting}},
		"키 없이 링크를 기다림":      {"", tailnet.Status{State: tailnet.StateNeedsAuth}},
	}
	for name, testCase := range cases {
		t.Run(name, func(t *testing.T) {
			shortAnswerGrace(t, 10*time.Millisecond)
			node := &countingNode{status: testCase.status}
			fixture := newLoginFixture(t, func(int) tailnet.Node { return node })

			err := fixture.test("req-1", testCase.key, 900*time.Millisecond)
			if err == nil || errors.Is(err, ErrTailnetAuthKeyUnanswered) {
				t.Fatalf("err = %v, want 한도에서 끝난 오류", err)
			}
			if node.closes != 0 {
				t.Errorf("closes = %d — 기다리는 중에 노드를 버렸다", node.closes)
			}
		})
	}
}

// 화면은 이 표시로 "로그인 링크를 받는 중" 대신 "인증키를 확인하는 중" 이라고 말한다. 진행 상태와 주기적으로 읽는
// 상태가 같은 말을 해야 문구가 깜빡이지 않는다.
func TestTailnetStatusSaysWhetherAnAuthKeyIsUsed(t *testing.T) {
	for _, key := range []string{"key", "", "  "} {
		node := &countingNode{status: tailnet.Status{State: tailnet.StateRunning, Online: true}}
		fixture := newLoginFixture(t, func(int) tailnet.Node { return node })
		if err := fixture.test("req-1", key, 5*time.Second); err != nil {
			t.Fatalf("key %q: %v", key, err)
		}
		want := strings.TrimSpace(key) != ""
		if got := fixture.last(t, "req-1").UsesAuthKey; got != want {
			t.Errorf("key %q: 진행 상태 usesAuthKey = %v, want %v", key, got, want)
		}
		status, _ := fixture.tailnets.StatusOf(context.Background(), "corp")
		if got := fixture.tailnetStatusPayloadFor("corp", status).UsesAuthKey; got != want {
			t.Errorf("key %q: 읽는 상태 usesAuthKey = %v, want %v", key, got, want)
		}
	}
}

func waitUntil(t *testing.T, ready func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ready() {
		if time.Now().After(deadline) {
			t.Fatal("기다리던 상태가 오지 않았다")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
