package sshsession_test

import (
	"errors"
	"os"
	"testing"
	"time"

	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/silentserver"
	"dolssh/services/ssh-core/internal/sshsession"
)

func silentPayload(server *silentserver.Server) protocol.ConnectPayload {
	return protocol.ConnectPayload{
		Host:                 "127.0.0.1",
		Port:                 server.Port,
		Username:             "tester",
		AuthType:             "password",
		Password:             "pw",
		TrustedHostKeyBase64: server.HostKeyBase64,
	}
}

// 로그인은 됐는데 셸을 열어 주지 않는 서버. 끝없이 기다리지 않고 끝나며, 연결도 남기지 않는다.
func TestConnectGivesUpWhenTheServerNeverOpensAShell(t *testing.T) {
	server := silentserver.Start(t)
	manager := sshsession.NewManagerWithConfig(
		func(protocol.Event) {}, nil,
		sshsession.ManagerConfig{OpenTimeout: 100 * time.Millisecond},
	)
	err := manager.Connect("s1", "r1", silentPayload(server))
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("Connect() = %v, want a deadline error", err)
	}
	server.WaitOpen(t, 0)
}

// 그 사이 탭을 닫으면 바로 끝나고, 서버에 연결이 남지 않는다.
func TestDisconnectEndsAConnectWaitingForAShell(t *testing.T) {
	server := silentserver.Start(t)
	manager := sshsession.NewManagerWithConfig(func(protocol.Event) {}, nil, sshsession.ManagerConfig{})
	done := make(chan error, 1)
	go func() { done <- manager.Connect("s1", "r1", silentPayload(server)) }()
	server.WaitOpen(t, 1)

	manager.CancelInFlight("s1")
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Connect() succeeded although the tab was closed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Connect() is still waiting after the tab was closed")
	}
	server.WaitOpen(t, 0)
}
