package tmuxsession

import (
	"io"
	"strings"
	"testing"
	"time"

	"dolssh/services/ssh-core/pkg/coretypes"
)

// runStreamUntilEvent 는 stream 에 feed 를 흘려보낸 뒤 EOF 를 주고, 첫 emit 이벤트를 받는다.
func runStreamUntilEvent(t *testing.T, feed string) coretypes.Event {
	t.Helper()
	return runStreamUntil(t, feed, "")
}

// runStreamUntil 은 want 이벤트가 나올 때까지 기다린다(빈 값이면 아무거나). 오류 이벤트가 먼저 나오면 그것을 돌려준다.
func runStreamUntil(t *testing.T, feed string, want coretypes.EventType) coretypes.Event {
	t.Helper()
	events := make(chan coretypes.Event, 8)
	m := NewManager(
		func(e coretypes.Event) { events <- e },
		func(coretypes.StreamFrame, []byte) {},
	)
	handle := &controlHandle{id: "ctl", closed: make(chan struct{})}
	m.mu.Lock()
	m.controls["ctl"] = handle
	m.mu.Unlock()

	pr, pw := io.Pipe()
	go m.stream(handle, pr)
	go func() {
		_, _ = io.WriteString(pw, feed)
		_ = pw.Close() // EOF
	}()

	timeout := time.After(2 * time.Second)
	for {
		select {
		case ev := <-events:
			if want == "" || ev.Type == want || ev.Type == coretypes.EventError {
				return ev
			}
		case <-timeout:
			t.Fatal("no event emitted")
			return coretypes.Event{}
		}
	}
}

// 원격에 tmux 가 없으면 셸이 "command not found" 를 내고 채널이 닫힌다. control 프로토콜
// (% notification)이 한 번도 시작되지 않았으므로 탭을 조용히 닫는 대신 EventError 로
// 표면화돼야 한다(원인을 사용자에게 알림).
func TestStreamReportsErrorWhenTmuxNeverStarts(t *testing.T) {
	ev := runStreamUntilEvent(t, "bash: tmux: command not found\n")
	if ev.Type != coretypes.EventError {
		t.Fatalf("want EventError, got %s", ev.Type)
	}
	payload, ok := ev.Payload.(coretypes.ErrorPayload)
	if !ok {
		t.Fatalf("want ErrorPayload, got %T", ev.Payload)
	}
	if !strings.Contains(payload.Message, "tmux") {
		t.Fatalf("message missing tmux hint: %q", payload.Message)
	}
	// 캡처한 셸 출력이 메시지에 포함돼야 진단이 쉽다.
	if !strings.Contains(payload.Message, "command not found") {
		t.Fatalf("message should include captured shell output: %q", payload.Message)
	}
}

// 이미 있는 이름으로 새 세션을 만들거나 없는 세션에 붙으면 tmux 는 이유를 남기고 바로 나간다. 그 이유가 버려지면 탭이
// 잠깐 떴다가 말없이 사라진다.
func TestStreamReportsWhyTmuxRefusedToAttach(t *testing.T) {
	for _, reason := range []string{"duplicate session: 서버", "can't find session: 없음"} {
		ev := runStreamUntilEvent(t, "\x1bP1000p%begin 1 2 0\r\n"+reason+"\r\n%error 1 2 0\r\n%exit\r\n\x1b\\")
		if payload, ok := ev.Payload.(coretypes.ErrorPayload); !ok || ev.Type != coretypes.EventError || payload.Message != reason {
			t.Fatalf("want EventError %q, got %s %+v", reason, ev.Type, ev.Payload)
		}
	}
}

// 붙은 뒤에 거절된 명령(구버전이 모르는 문법 등)은 정상 종료를 오류로 바꾸지 않는다.
func TestStreamExitsNormallyAfterARejectedCommand(t *testing.T) {
	feed := "%begin 1 0 0\n%end 1 0 0\n%session-changed $0 work\n%begin 2 1 1\nunknown command: x\n%error 2 1 1\n%exit\n"
	if ev := runStreamUntil(t, feed, coretypes.EventClosed); ev.Payload.(coretypes.ClosedPayload).Reason != "remote-exit" {
		t.Fatalf("want remote-exit, got %+v", ev.Payload)
	}
}

// control 프로토콜이 시작된 뒤(=% 라인을 봤음) 채널이 끊기면 비정상 단절로 보고
// EventClosed(transport) — 자동 재연결 대상이다. tmux 부재로 오탐하면 안 된다.
func TestStreamClosesAsTransportAfterControlStarted(t *testing.T) {
	// %begin 은 sawControl 을 세우지만 자체 emit 은 없어, 첫 이벤트가 EOF 종료가 된다.
	ev := runStreamUntilEvent(t, "%begin 1 0\n")
	if ev.Type != coretypes.EventClosed {
		t.Fatalf("want EventClosed, got %s", ev.Type)
	}
	payload, ok := ev.Payload.(coretypes.ClosedPayload)
	if !ok {
		t.Fatalf("want ClosedPayload, got %T", ev.Payload)
	}
	if payload.Reason != "transport" {
		t.Fatalf("want reason transport, got %q", payload.Reason)
	}
}
