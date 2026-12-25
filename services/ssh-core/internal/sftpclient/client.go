// Package sftpclient 는 SSH 연결 위에 SFTP 를 여는 하나의 길이다. 데스크톱(internal/sftp)과 폰(mobile/session)이 함께 쓴다.
//
// pkg/sftp 는 서버의 답을 끝없이 기다리고, 닫을 때도 서버가 채널을 닫아 주기를 기다린다. 서버가 멈추면 어느 쪽도 끝나지 않으므로,
// 여기서 서버가 마지막으로 말한 때를 적어 두고 닫기를 오래 기다리지 않는다.
package sftpclient

import (
	"io"
	"sync/atomic"
	"time"

	sftppkg "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// closeWait 는 서버가 채널을 닫아 주기를 기다리는 시간이다. 멀쩡한 서버는 한 번 오가면 닫는다.
const closeWait = 2 * time.Second

// ConcurrentRequestsPerFile 은 한 파일에 답을 기다리지 않고 보내 두는 요청의 수다. 하나씩 묻고 답하면 멀리 있는 서버와는 느리다.
const ConcurrentRequestsPerFile = 128

// Client 는 서버가 마지막으로 답한 때를 아는 SFTP 클라이언트다.
type Client struct {
	*sftppkg.Client
	heardAt *atomic.Int64
}

// Open 은 연결 위에 SFTP 채널을 연다. 서버가 답하지 않으면 끝나지 않으므로, 부르는 쪽이 상한을 건다(sshconn.WatchOpening).
func Open(connection *ssh.Client) (*Client, error) {
	session, err := connection.NewSession()
	if err != nil {
		return nil, err
	}
	client, err := openOn(session)
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	return client, nil
}

func openOn(session *ssh.Session) (*Client, error) {
	stdin, err := session.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := session.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := session.RequestSubsystem("sftp"); err != nil {
		return nil, err
	}
	// 서버가 오류 출력으로 보내는 것(배너 등)은 버리되 읽기는 한다. 읽지 않으면 채널의 창이 차서 답까지 멈춘다.
	go func() { _, _ = io.Copy(io.Discard, stderr) }()

	heardAt := &atomic.Int64{}
	heardAt.Store(time.Now().UnixNano())
	client, err := sftppkg.NewClientPipe(
		&listeningReader{reader: stdout, heardAt: heardAt},
		stdin,
		sftppkg.UseConcurrentReads(true),
		sftppkg.UseConcurrentWrites(true),
		sftppkg.MaxConcurrentRequestsPerFile(ConcurrentRequestsPerFile),
	)
	if err != nil {
		return nil, err
	}
	return &Client{Client: client, heardAt: heardAt}, nil
}

// SilentFor 는 서버에서 마지막으로 무언가 받은 뒤 지난 시간이다. 물은 것이 없어도 늘어난다 — 답을 기다리는 중인지는 부르는 쪽이 안다.
func (c *Client) SilentFor() time.Duration {
	if c == nil {
		return 0
	}
	return time.Since(time.Unix(0, c.heardAt.Load()))
}

// Close 는 SFTP 채널을 닫는다. 답 없는 서버는 채널 닫기에도 답하지 않으므로 잠깐만 기다린다 — 닫으라는 말은 보냈고, 남은 기다림은
// 연결이 닫힐 때 끝난다.
func (c *Client) Close() error {
	closed := make(chan error, 1)
	go func() { closed <- c.Client.Close() }()
	timer := time.NewTimer(closeWait)
	defer timer.Stop()
	select {
	case err := <-closed:
		return err
	case <-timer.C:
		return nil
	}
}

type listeningReader struct {
	reader  io.Reader
	heardAt *atomic.Int64
}

func (r *listeningReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if n > 0 {
		r.heardAt.Store(time.Now().UnixNano())
	}
	return n, err
}
