package forwarding

import (
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/silentserver"
)

func startOnSilentServer(t *testing.T, events chan protocol.Event) (*Service, *silentserver.Server, int) {
	t.Helper()
	server := silentserver.Start(t)
	service := New(func(event protocol.Event) { events <- event })
	t.Cleanup(service.Shutdown)
	if err := service.Start("rule-1", "req-1", protocol.PortForwardStartPayload{
		Host:                 "127.0.0.1",
		Port:                 server.Port,
		Username:             "tester",
		AuthType:             "password",
		Password:             "pw",
		TrustedHostKeyBase64: server.HostKeyBase64,
		Mode:                 "local",
		BindAddress:          "127.0.0.1",
		TargetHost:           "127.0.0.1",
		TargetPort:           1,
	}); err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	for {
		select {
		case event := <-events:
			if event.Type == protocol.EventPortForwardStarted {
				return service, server, event.Payload.(protocol.PortForwardStartedPayload).BindPort
			}
		case <-time.After(3 * time.Second):
			t.Fatal("the forward did not start")
		}
	}
}

// 서버가 연결을 끊으면 포워딩도 실패로 끝난다. 예전에는 화면이 Running 인 채 통로만 죽고 아무도 다시 붙지 않았다.
func TestForwardFailsWhenTheConnectionIsLost(t *testing.T) {
	events := make(chan protocol.Event, 64)
	_, server, port := startOnSilentServer(t, events)

	server.HangUp()
	select {
	case event := <-events:
		payload, ok := event.Payload.(protocol.ErrorPayload)
		if event.Type != protocol.EventPortForwardError || !ok {
			t.Fatalf("event = %+v, want a port forward error", event)
		}
		// 앱은 이 말로 "연결이 중간에 끊겼다" 는 문구를 고른다.
		if !strings.Contains(payload.Message, "connection reset") {
			t.Fatalf("message = %q, want the app's wording for a dropped connection", payload.Message)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("nobody noticed that the connection was gone")
	}
	if conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("the local port still accepts connections")
	}
	select {
	case event := <-events:
		t.Fatalf("the same drop was reported twice: %+v", event)
	case <-time.After(100 * time.Millisecond):
	}
}

// 우리가 멈춘 것은 끊김으로 알리지 않는다.
func TestStoppingAForwardIsNotReportedAsALostConnection(t *testing.T) {
	events := make(chan protocol.Event, 64)
	service, _, _ := startOnSilentServer(t, events)
	if err := service.Stop("rule-1", "req-2"); err != nil {
		t.Fatalf("Stop() error = %v", err)
	}
	if event := <-events; event.Type != protocol.EventPortForwardStopped {
		t.Fatalf("event = %+v, want stopped", event)
	}
	select {
	case event := <-events:
		t.Fatalf("an extra event followed the stop: %+v", event)
	case <-time.After(150 * time.Millisecond):
	}
}
