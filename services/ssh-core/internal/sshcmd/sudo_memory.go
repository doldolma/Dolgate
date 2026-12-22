package sshcmd

import (
	"context"
	"sync"
)

// SudoMemory 는 한 연결에서 sudo 에 되물릴 비밀번호다 — 접속에 쓴 비밀번호, 또는 사람이 친 것 중 sudo 가 받아들인 것.
//
// **로그인 비밀번호를 연결이 사는 동안 들고 있는다는 뜻이다.** 되물리려면 가지고 있어야 하고, 대신 범위를 좁게 둔다 —
// 비밀번호로 붙은 연결에서만 채우고, 명령줄이 아니라 stdin 으로만 흘리고, 한 번 틀리면 이 연결에서는 다시 내밀지 않는다.
//
// 맞는지 아직 모르는 비밀번호는 **한 번에 한 명령만** 내민다. 여러 명령(MCP 의 동시 명령, 세션 패널의 승격 조회)이
// 한꺼번에 틀린 비밀번호를 내밀면 그 수만큼 틀려 pam_faillock 이 계정을 잠근다. 나머지는 결과를 기다렸다가, 맞았으면
// 같이 쓰고 틀렸으면 내밀지 않는다. 결과는 그때 내민 비밀번호에만 적용한다 — 늦게 온 '틀림' 이 그사이 사람이 넣은 맞는
// 비밀번호를 지우지 않게.
type SudoMemory struct {
	mu       sync.Mutex
	password string
	// verified 는 sudo 가 이 비밀번호를 받아들인 적이 있다는 뜻이다 — 그 뒤로는 여러 명령이 같이 내민다.
	verified bool
	denied   bool
	// trying 은 맞는지 모르는 비밀번호를 한 명령이 내밀고 결과를 기다리는 동안 열려 있다(끝나면 닫는다).
	trying chan struct{}
}

// SudoOutcome 은 내민 비밀번호의 결과다.
type SudoOutcome int

const (
	// SudoUnknown 은 결과를 모른다는 뜻이다(시간 초과·채널 오류·내밀지 않았다) — 아무것도 바꾸지 않는다.
	SudoUnknown SudoOutcome = iota
	// SudoAccepted 는 sudo 가 명령을 시작했다는 뜻이다.
	SudoAccepted
	// SudoRefused 는 sudo 가 비밀번호를 거절했다는 뜻이다(명령은 돌지 않았다).
	SudoRefused
)

// SudoAttempt 는 내준 비밀번호 한 번이다. 내밀었으면 Done 으로 결과를 알린다 — 다른 명령이 그 결과를 기다린다.
type SudoAttempt struct {
	memory   *SudoMemory
	password string
	// gate 는 이 시도가 맞는지 모르는 비밀번호를 혼자 내미는 중일 때 끝나면 닫을 문이다.
	gate chan struct{}
	// typed 는 사람이 방금 친 비밀번호라는 뜻이다 — 받아들여지면 기억하고, 틀려도 기억한 것은 건드리지 않는다.
	typed bool
	once  sync.Once
}

// SetLogin 은 비밀번호로 붙은 연결에만 되물릴 값을 남긴다.
func (m *SudoMemory) SetLogin(authType, password string) {
	if authType != "password" || password == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.password = password
}

// Take 는 지금 내밀 비밀번호를 준다. 없거나 이미 틀렸으면 "" 와 nil 이다 — 부른 쪽은 원격을 건드리지 않고 끝낸다.
// 맞는지 모르는 비밀번호를 다른 명령이 내밀고 있으면 그 결과를 기다린다(ctx 가 끝나면 "" 와 nil).
func (m *SudoMemory) Take(ctx context.Context) (string, *SudoAttempt) {
	for {
		m.mu.Lock()
		if m.denied || m.password == "" {
			m.mu.Unlock()
			return "", nil
		}
		if m.verified {
			attempt := &SudoAttempt{memory: m, password: m.password}
			m.mu.Unlock()
			return attempt.password, attempt
		}
		if m.trying == nil {
			m.trying = make(chan struct{})
			attempt := &SudoAttempt{memory: m, password: m.password, gate: m.trying}
			m.mu.Unlock()
			return attempt.password, attempt
		}
		wait := m.trying
		m.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return "", nil
		}
	}
}

// Typed 는 사람이 방금 친 비밀번호로 한 번 해 볼 때 쓴다. sudo 가 받아들이면 이 연결이 기억한다(다음부터 되물린다).
func (m *SudoMemory) Typed(password string) *SudoAttempt {
	return &SudoAttempt{memory: m, password: password, typed: true}
}

// Done 은 내민 비밀번호의 결과를 알린다. 여러 번 불러도 처음 것만 쓴다. nil 에도 부를 수 있다.
func (a *SudoAttempt) Done(outcome SudoOutcome) {
	if a == nil {
		return
	}
	a.once.Do(func() {
		m := a.memory
		m.mu.Lock()
		defer m.mu.Unlock()
		switch {
		case a.typed:
			if outcome == SudoAccepted {
				m.password = a.password
				m.verified = true
				m.denied = false
			}
		case m.password == a.password && outcome == SudoAccepted:
			m.verified = true
		case m.password == a.password && outcome == SudoRefused:
			m.denied = true
			m.verified = false
		}
		if a.gate != nil && m.trying == a.gate {
			close(a.gate)
			m.trying = nil
		}
	})
}
