package main

import "golang.org/x/crypto/ssh"

// Windows 에는 이 서버가 쓰는 셸이 없다. 이것을 쓰는 시험은 Windows 에서 건너뛴다.
func serveRealSession(newChannel ssh.NewChannel, _ string) {
	_ = newChannel.Reject(ssh.Prohibited, "-root is not supported on Windows")
}
