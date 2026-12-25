package session

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/silentserver"
	"dolssh/services/ssh-core/internal/sshconn"
)

func dialSilent(t *testing.T, server *silentserver.Server) *Conn {
	t.Helper()
	conn, err := dialConn("conn-silent", sshconn.Target{
		Host:                 "127.0.0.1",
		Port:                 server.Port,
		Username:             "tester",
		AuthType:             "password",
		Password:             "pw",
		TrustedHostKeyBase64: server.HostKeyBase64,
	}, sshconn.DefaultConfig)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// Closing a session whose shell or SFTP the server never opened has to end at
// once and leave nothing connected.
func TestCancellingAnOpenThatTheServerNeverAnswersEndsTheConnection(t *testing.T) {
	openings := map[string]func(*Conn, context.Context) error{
		"shell": func(conn *Conn, ctx context.Context) error {
			_, err := conn.StartShell(ctx, ShellOptions{Term: TerminalXterm256, DisableShellIntegration: true})
			return err
		},
		"sftp": func(conn *Conn, ctx context.Context) error {
			_, err := conn.StartSFTP(ctx)
			return err
		},
	}
	for name, open := range openings {
		t.Run(name, func(t *testing.T) {
			server := silentserver.Start(t)
			conn := dialSilent(t, server)
			server.WaitOpen(t, 1)

			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- open(conn, ctx) }()
			time.Sleep(20 * time.Millisecond)
			cancel()

			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("open = %v, want context.Canceled", err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("still waiting for the server after the session was closed")
			}
			server.WaitOpen(t, 0)
		})
	}
}

// A request the server never answers ends on its own, and closing the session
// ends it at once — that is what lets the app stop a transfer.
func TestSFTPRequestEndsWhenTheServerGoesSilentOrTheSessionCloses(t *testing.T) {
	unanswered := func(*sftppkg.Client) (struct{}, error) { select {} }

	sftp, _ := newSFTP(t)
	if _, err := ask(sftp, 60*time.Millisecond, unanswered); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("ask() = %v, want a deadline error", err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := ask(sftp, time.Minute, unanswered)
		done <- err
	}()
	time.Sleep(20 * time.Millisecond)
	_ = sftp.Close()
	select {
	case err := <-done:
		if !errors.Is(err, ErrSFTPClosed) {
			t.Fatalf("ask() = %v after Close, want ErrSFTPClosed", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the request outlived the session")
	}
}

// As long as packets keep arriving a slow server is not a silent one.
func TestSFTPRequestKeepsWaitingWhileTheServerIsSending(t *testing.T) {
	sftp, dir := newSFTP(t)
	slow := func(client *sftppkg.Client) (int, error) {
		for range 10 {
			time.Sleep(20 * time.Millisecond)
			if _, err := client.Stat(dir); err != nil {
				return 0, err
			}
		}
		return 1, nil
	}
	if done, err := ask(sftp, 80*time.Millisecond, slow); err != nil || done != 1 {
		t.Fatalf("ask() = %v, %v for a server that kept answering", done, err)
	}
}
