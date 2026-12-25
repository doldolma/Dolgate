package sshconn

import (
	"context"
	"fmt"
	"net"
	"os"
	"time"

	"golang.org/x/crypto/ssh"
)

// DialThrough 는 붙어 있는 SSH 연결 너머의 주소로 TCP 연결을 연다(점프 호스트·원격 데스크톱 터널).
//
// 대상이 꺼져 있거나 방화벽이 버리면 가운데 서버는 자기 커널의 상한(몇 분)까지 아무 말이 없다. 직접 붙을 때와 같은 상한을 여기서
// 건다. 그만두면(ctx 취소) 바로 끝난다. 늦게 열린 통로는 x/crypto 가 닫는다.
func DialThrough(ctx context.Context, client *ssh.Client, addr string, timeout time.Duration) (net.Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := client.DialContext(dialCtx, "tcp", addr)
	if err != nil && ctx.Err() == nil && dialCtx.Err() != nil {
		return nil, fmt.Errorf("%s did not answer within %s: %w", addr, timeout, os.ErrDeadlineExceeded)
	}
	return conn, err
}
