// Package silentserver 는 시험용 SSH 서버다. 로그인까지는 받아 주고, 그 뒤로는 어떤 물음에도 답하지 않는다 — 로그인 절차가 멈춘
// 서버나, 끊겼다는 소식 없이 사라진 연결을 흉내 낸다.
package silentserver

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"net"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type Server struct {
	Port          int
	HostKeyBase64 string

	mu    sync.Mutex
	open  int
	conns []net.Conn
}

// Start 는 아무 사용자·비밀번호나 받아 주는 서버를 띄운다. 시험이 끝나면 내린다.
func Start(t testing.TB) *Server {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{
		PasswordCallback: func(ssh.ConnMetadata, []byte) (*ssh.Permissions, error) { return nil, nil },
	}
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{
		Port:          listener.Addr().(*net.TCPAddr).Port,
		HostKeyBase64: base64.StdEncoding.EncodeToString(signer.PublicKey().Marshal()),
	}
	t.Cleanup(func() {
		_ = listener.Close()
		server.HangUp()
	})
	go func() {
		for {
			raw, err := listener.Accept()
			if err != nil {
				return
			}
			go server.serve(raw, config)
		}
	}()
	return server
}

func (s *Server) serve(raw net.Conn, config *ssh.ServerConfig) {
	defer raw.Close()
	_, chans, reqs, err := ssh.NewServerConn(raw, config)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.open++
	s.conns = append(s.conns, raw)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.open--
		s.mu.Unlock()
	}()
	go func() {
		for range chans {
		}
	}()
	for range reqs {
	}
}

// Open 은 지금 로그인해 있는 연결 수다.
func (s *Server) Open() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.open
}

// HangUp 은 붙어 있는 연결을 모두 끊는다.
func (s *Server) HangUp() {
	s.mu.Lock()
	conns := s.conns
	s.conns = nil
	s.mu.Unlock()
	for _, conn := range conns {
		_ = conn.Close()
	}
}

// WaitOpen 은 로그인해 있는 연결이 count 개가 될 때까지 기다린다.
func (s *Server) WaitOpen(t testing.TB, count int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for s.Open() != count {
		if time.Now().After(deadline) {
			t.Fatalf("%d connections are open, want %d", s.Open(), count)
		}
		time.Sleep(2 * time.Millisecond)
	}
}
