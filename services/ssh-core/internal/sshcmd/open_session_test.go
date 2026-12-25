package sshcmd

import (
	"net"
	"strconv"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"dolssh/services/ssh-core/internal/silentserver"
)

// 보조 명령의 상한은 채널이 열리기를 기다리는 시간까지 포함한다. 접속 직후 셸을 알아보는 명령이 여기서 멈추면 탭이 "연결 중" 에 남는다.
func TestRunWithTimeoutCoversAServerThatNeverOpensAChannel(t *testing.T) {
	server := silentserver.Start(t)
	client, err := ssh.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(server.Port)), &ssh.ClientConfig{
		User:            "tester",
		Auth:            []ssh.AuthMethod{ssh.Password("pw")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer client.Close()

	started := time.Now()
	if _, _, err := RunWithTimeout(client, "true", 80*time.Millisecond); err == nil {
		t.Fatal("RunWithTimeout() succeeded on a server that never answers")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("took %v", elapsed)
	}
}
