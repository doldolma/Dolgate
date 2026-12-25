package sshconn

import (
	"context"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

// OpenTimeout 은 로그인한 뒤 셸·SFTP 가 열리기를 기다리는 상한이다.
//
// 보통은 한 번 오가면 끝난다. 넉넉히 잡는 까닭은 느리지만 멀쩡한 서버다 — 원격의 로그인 절차(systemd-logind 가 답하지 않을 때의
// 25초, 네트워크 홈 붙이기)가 이 구간에 들어간다.
const OpenTimeout = 60 * time.Second

// Opening 은 로그인한 연결 위에서 셸·SFTP 를 여는 동안 지켜본다.
//
// x/crypto 의 NewSession·RequestPty·Shell 은 서버의 답을 끝없이 기다린다. 그 기다림을 푸는 방법은 연결을 닫는 것뿐이라, 상한을
// 넘기거나 여는 중에 그만두면(ctx 취소 — 탭 닫기) 여기서 닫는다.
type Opening struct {
	client  io.Closer
	limit   time.Duration
	mu      sync.Mutex
	settled bool
	reason  error
	timer   *time.Timer
	release func() bool
}

// WatchOpening 은 지켜보기를 시작한다. 여는 일이 끝나면(성공이든 실패든) 반드시 Finish 를 부른다.
func WatchOpening(ctx context.Context, client io.Closer, limit time.Duration) *Opening {
	opening := &Opening{client: client, limit: limit}
	opening.mu.Lock()
	defer opening.mu.Unlock()
	opening.timer = time.AfterFunc(limit, func() {
		opening.giveUp(fmt.Errorf("the server did not open a session within %s: %w", limit, os.ErrDeadlineExceeded))
	})
	opening.release = context.AfterFunc(ctx, func() { opening.giveUp(ctx.Err()) })
	return opening
}

func (o *Opening) giveUp(reason error) {
	o.mu.Lock()
	if o.settled {
		o.mu.Unlock()
		return
	}
	o.settled = true
	o.reason = reason
	o.mu.Unlock()
	_ = o.client.Close()
}

// Finish 는 지켜보기를 끝내고, 여는 일의 결과를 돌려준다. 여기서 닫아 실패한 것이면 닫은 까닭이 그 결과다 — 닫은 뒤의 오류(EOF)는
// 무슨 일이 있었는지 말해 주지 않는다. 그 밖의 실패(서버의 거절)는 그대로 돌려주고 연결은 닫지 않는다.
func (o *Opening) Finish(err error) error {
	o.timer.Stop()
	o.release()
	o.mu.Lock()
	settled := o.settled
	o.settled = true
	reason := o.reason
	o.mu.Unlock()
	if settled && reason != nil {
		return reason
	}
	return err
}
