package sshconn

import (
	"fmt"
	"io"
	"time"

	"golang.org/x/crypto/ssh"
)

// 붙은 연결이 살아 있는지 묻는 간격이다. 터미널 세션과 같다 — 답이 잇달아 세 번 없으면(40초쯤) 죽은 것으로 본다.
const (
	KeepAliveInterval     = 10 * time.Second
	KeepAliveProbeTimeout = 10 * time.Second
	KeepAliveMaxFailures  = 3
)

// WaitUntilLost 는 연결이 끊길 때까지 기다렸다가 그 까닭을 돌려준다. stop 이 닫히면 nil 이다(우리가 끊는 것이다).
//
// 서버가 끊은 것은 client.Wait 가 바로 알지만, 답 없이 사라진 것(랜선 뽑힘·절전·NAT 만료)은 커널이 몇 분 뒤에야 알려 준다. 그래서
// 살아 있는지 묻는다. 화면에 셸이 없는 연결(포트 포워딩·SFTP)은 이것이 없으면 끊긴 것을 아무도 모른다.
func WaitUntilLost(client *ssh.Client, stop <-chan struct{}) error {
	return waitUntilLost(client, stop, KeepAliveInterval, KeepAliveProbeTimeout, KeepAliveMaxFailures)
}

func waitUntilLost(client *ssh.Client, stop <-chan struct{}, interval, probeTimeout time.Duration, maxFailures int) error {
	ended := make(chan error, 1)
	go func() { ended <- client.Wait() }()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	failures := 0
	for {
		select {
		case <-stop:
			return nil
		case err := <-ended:
			if err == nil {
				err = io.EOF
			}
			return err
		case <-ticker.C:
			if AnswersKeepAlive(client, stop, probeTimeout) {
				failures = 0
				continue
			}
			failures++
			if failures >= maxFailures {
				return fmt.Errorf("ssh keepalive failed after %d attempts", failures)
			}
		}
	}
}

// AnswersKeepAlive 는 서버가 timeout 안에 답하는지다. 멈추는 중이면(stop) 실패로 치지 않는다.
//
// 답을 기다리는 고루틴은 연결이 닫힐 때 함께 끝난다.
func AnswersKeepAlive(client *ssh.Client, stop <-chan struct{}, timeout time.Duration) bool {
	answered := make(chan error, 1)
	go func() {
		// 답을 받아야(wantReply) 연결이 살아 있는지 안다. 모르는 요청이라고 거절하는 것도 답이다.
		_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
		answered <- err
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-answered:
		return err == nil
	case <-timer.C:
		return false
	case <-stop:
		return true
	}
}
