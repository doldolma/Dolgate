package sshconn

import (
	"context"
	"fmt"
	"io"
	"os"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

// SSH 에이전트(1Password·gpg-agent 등)를 기다리는 상한이다. 서버를 기다리는 상한보다 길다 — 잠긴 에이전트는 키 목록에도 잠금
// 해제를 물을 수 있고, 서명은 사람이 승인하는 일이다(지문·보안 키).
const (
	agentListTimeout = 30 * time.Second
	agentSignTimeout = 2 * time.Minute
)

// agentWait 는 에이전트에 묻는 동안 지킬 것이다. DialClient 가 채운다.
type agentWait struct {
	// ctx 가 취소되면(탭 닫기) 에이전트를 기다리지 않는다.
	ctx context.Context
	// guard 는 서버가 멈췄는지 보는 감시다. 사람이 서명을 승인하는 동안 서버가 조용한 것은 정지가 아니다.
	guard *stallGuard
}

// ask 는 에이전트에 묻는 일 하나에 상한을 건다. 답을 기다리는 읽기는 소켓을 닫아야 풀리므로, 상한을 넘기거나 그만두면 닫는다.
func (w agentWait) ask(agent io.Closer, limit time.Duration, question func() error) error {
	ctx := w.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	var overdue atomic.Bool
	timer := time.AfterFunc(limit, func() {
		overdue.Store(true)
		_ = agent.Close()
	})
	defer timer.Stop()
	release := context.AfterFunc(ctx, func() { _ = agent.Close() })
	defer release()

	err := question()
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return ctx.Err()
	case overdue.Load():
		return fmt.Errorf("the agent did not answer within %s: %w", limit, os.ErrDeadlineExceeded)
	default:
		return err
	}
}

// approvals 는 에이전트의 signer 들을, 서명을 기다리는 동안 상한과 정지 감시를 챙기는 것으로 감싼다.
func (w agentWait) approvals(agent io.Closer, signers []ssh.Signer) []ssh.Signer {
	wrapped := make([]ssh.Signer, 0, len(signers))
	for _, signer := range signers {
		if algorithmSigner, ok := signer.(ssh.AlgorithmSigner); ok {
			wrapped = append(wrapped, &approvedSigner{AlgorithmSigner: algorithmSigner, wait: w, agent: agent})
			continue
		}
		wrapped = append(wrapped, signer)
	}
	return wrapped
}

type approvedSigner struct {
	ssh.AlgorithmSigner
	wait  agentWait
	agent io.Closer
}

func (s *approvedSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	return s.approve(func() (*ssh.Signature, error) { return s.AlgorithmSigner.Sign(rand, data) })
}

func (s *approvedSigner) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	return s.approve(func() (*ssh.Signature, error) {
		return s.AlgorithmSigner.SignWithAlgorithm(rand, data, algorithm)
	})
}

func (s *approvedSigner) approve(sign func() (*ssh.Signature, error)) (*ssh.Signature, error) {
	if s.wait.guard != nil {
		s.wait.guard.Pause()
		defer s.wait.guard.Resume()
	}
	var signature *ssh.Signature
	err := s.wait.ask(s.agent, agentSignTimeout, func() (signErr error) {
		signature, signErr = sign()
		return signErr
	})
	if err != nil {
		return nil, err
	}
	return signature, nil
}
