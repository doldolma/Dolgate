package mobile

import (
	"bytes"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"dolssh/services/ssh-core/mobile/internal/sshtest"
)

// 화면이 못 따라가면 서버에서 덜 읽는다.
//
// 폰에서 `yes` 를 치면 메모리가 1초에 40MB 씩 늘어 50초쯤 OS 가 앱을 껐다. 링 버퍼는 엔진이 갖는 양만 묶고, 앱으로 넘긴 뒤
// 화면까지 가는 길에 쌓이는 것은 묶지 않았다.

// countingListener 는 받은 양만 센다. handled 가 있으면 받은 것을 처리했다고 알린다.
type countingListener struct {
	received atomic.Int64
	handled  func(n int64)

	mu   sync.Mutex
	tail []byte
}

func (l *countingListener) OnChunk(_ int64, _ float64, _ int, data []byte) {
	l.received.Add(int64(len(data)))
	l.mu.Lock()
	l.tail = append(l.tail, data...)
	if len(l.tail) > 64 {
		l.tail = append([]byte(nil), l.tail[len(l.tail)-64:]...)
	}
	l.mu.Unlock()
	if l.handled != nil {
		l.handled(int64(len(data)))
	}
}

func (l *countingListener) OnDropped(int64, int64) {}

func (l *countingListener) endsWith(suffix string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return bytes.HasSuffix(l.tail, []byte(suffix))
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting: %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// settled 는 값이 더 늘지 않을 때까지 기다려 돌려준다.
func settled(t *testing.T, value func() int64) int64 {
	t.Helper()
	last := value()
	eventually(t, "the output to stop growing", func() bool {
		time.Sleep(150 * time.Millisecond)
		now := value()
		stopped := now == last
		last = now
		return stopped
	})
	return last
}

func startFlood(t *testing.T) (*sshtest.Server, *Shell) {
	t.Helper()
	server := newTestServer(t)
	shell, err := connectTest(t, server, 30, 100).StartShell(`{"disableShellIntegration":true}`, nil)
	if err != nil {
		t.Fatalf("start shell: %v", err)
	}
	t.Cleanup(func() { _ = shell.Close() })
	return server, shell
}

func flood(t *testing.T, shell *Shell) {
	t.Helper()
	if err := shell.SendData([]byte(sshtest.FloodTrigger)); err != nil {
		t.Fatalf("send: %v", err)
	}
}

// 처리하지 않은 것 1MB, 서버와의 창 2MB(x/crypto), 막 읽던 것 조금.
const mostInFlight = 4 << 20

func TestOutputWaitsWhileTheAppHasNotCaughtUp(t *testing.T) {
	server, shell := startFlood(t)
	silent := &countingListener{}
	id := shell.AddListener(silent, CursorLive, 0, 0, 0, 5)
	flood(t, shell)

	eventually(t, "the flood to begin", func() bool { return silent.received.Load() > 0 })
	if sent := settled(t, server.Flooded); sent > mostInFlight {
		t.Fatalf("the server got %d bytes out while the app handled none", sent)
	}

	// 멈춰 있어도 입력은 간다. 밀린 것을 처리하면 그 답이 바로 뒤에 온다.
	if err := shell.SendData([]byte{0x03}); err != nil {
		t.Fatalf("send Ctrl+C: %v", err)
	}
	var reported int64
	eventually(t, "the prompt after Ctrl+C", func() bool {
		received := silent.received.Load()
		shell.AckOutput(id, received-reported)
		reported = received
		return silent.endsWith(sshtest.FloodStopped)
	})
}

func TestOutputFlowsOnWhileTheAppKeepsUp(t *testing.T) {
	_, shell := startFlood(t)
	var id atomic.Int64
	busy := &countingListener{}
	busy.handled = func(n int64) { shell.AckOutput(id.Load(), n) }
	id.Store(shell.AddListener(busy, CursorLive, 0, 0, 0, 5))
	flood(t, shell)

	eventually(t, "far more than the limit to pass through", func() bool {
		return busy.received.Load() > 8*mostInFlight
	})
}

// 한 셸을 화면과 화면 사본이 따로 듣는다. 느린 쪽에 맞추고, 그 구독을 끊으면 이어진다.
func TestOutputFollowsTheSlowestListener(t *testing.T) {
	server, shell := startFlood(t)
	var quickID atomic.Int64
	quick := &countingListener{}
	quick.handled = func(n int64) { shell.AckOutput(quickID.Load(), n) }
	quickID.Store(shell.AddListener(quick, CursorLive, 0, 0, 0, 5))
	slowID := shell.AddListener(&countingListener{}, CursorLive, 0, 0, 0, 5)
	flood(t, shell)

	eventually(t, "the flood to begin", func() bool { return quick.received.Load() > 0 })
	held := settled(t, server.Flooded)
	if held > mostInFlight {
		t.Fatalf("the server got %d bytes out past the slow listener", held)
	}

	shell.RemoveListener(slowID)
	eventually(t, "the output to go on without it", func() bool {
		return server.Flooded() > held+4*mostInFlight
	})
}

func TestAHeldBackShellClosesAtOnce(t *testing.T) {
	server, shell := startFlood(t)
	silent := &countingListener{}
	shell.AddListener(silent, CursorLive, 0, 0, 0, 5)
	flood(t, shell)
	eventually(t, "the flood to begin", func() bool { return silent.received.Load() > 0 })
	settled(t, server.Flooded)

	if err := shell.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	select {
	case <-shell.shell.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the shell did not end while its output was held back")
	}
}
