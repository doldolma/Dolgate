package sshconn

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

type countingCloser struct{ closed atomic.Int32 }

func (c *countingCloser) Close() error {
	c.closed.Add(1)
	return nil
}

// 답하지 않는 서버: 상한이 되면 연결을 닫아 여는 일을 풀고, 닫은 뒤의 오류(EOF) 대신 까닭을 말한다.
func TestOpeningClosesTheConnectionWhenTheServerNeverAnswers(t *testing.T) {
	connection := &countingCloser{}
	opening := WatchOpening(context.Background(), connection, 30*time.Millisecond)
	waitFor(t, "the connection to be closed", func() bool { return connection.closed.Load() == 1 })

	if err := opening.Finish(errors.New("EOF")); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("Finish() = %v, want a deadline error", err)
	}
}

// 여는 중에 탭을 닫으면 연결도 닫힌다.
func TestOpeningClosesTheConnectionWhenCancelled(t *testing.T) {
	connection := &countingCloser{}
	ctx, cancel := context.WithCancel(context.Background())
	opening := WatchOpening(ctx, connection, time.Minute)
	cancel()
	waitFor(t, "the connection to be closed", func() bool { return connection.closed.Load() == 1 })

	if err := opening.Finish(errors.New("EOF")); !errors.Is(err, context.Canceled) {
		t.Fatalf("Finish() = %v, want context.Canceled", err)
	}
}

// 열린 뒤에는 상한도 취소도 그 연결을 건드리지 않는다.
func TestOpeningLeavesAnOpenedSessionAlone(t *testing.T) {
	connection := &countingCloser{}
	ctx, cancel := context.WithCancel(context.Background())
	opening := WatchOpening(ctx, connection, 30*time.Millisecond)
	if err := opening.Finish(nil); err != nil {
		t.Fatalf("Finish(nil) = %v", err)
	}
	cancel()
	time.Sleep(80 * time.Millisecond)
	if closed := connection.closed.Load(); closed != 0 {
		t.Fatalf("closed %d times after the session had opened", closed)
	}
}

func waitFor(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}
