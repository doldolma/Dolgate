package sshcmd

import (
	"bytes"
	"context"
	"io"
	"sync"
	"time"
)

// 실행 중인 명령의 출력을 내보낼 때 쓰는 스트림 번호.
const (
	StreamStdout = 0
	StreamStderr = 1
)

const (
	// streamFlushInterval 마다 모인 출력을 한 번에 내보낸다.
	streamFlushInterval = 100 * time.Millisecond
	// streamPendingLimit 는 한 번 내보낼 때까지 스트림마다 모아 두는 상한이다. 넘치면 오래된 것부터 버리고 버린 양을
	// 센다 — 출력이 아주 많은 명령(큰 파일을 cat)도 코어와 앱 사이 통로를 초당 몇 MB 넘게 채우지 않는다.
	streamPendingLimit = 256 << 10
	// sudoGateLimit 는 sudo 가 명령을 시작했다는 표식을 기다리며 붙잡아 두는 stdout 의 상한이다. 그 안에 표식이 없으면
	// 그 시도의 출력은 흘리지 않는다(최종 결과에는 그대로 있다).
	sudoGateLimit = 64 << 10
)

// OutputStream 은 실행 중인 명령의 출력을 조금씩 모아 내보낸다 — MCP 가 명령이 끝나기 전에 출력을 보게 한다. 명령의
// 최종 결과(앞부분·끝부분·길이)는 이것과 상관없이 OutputCapture 가 그대로 담는다.
type OutputStream struct {
	emit func(stream int, data []byte, skipped int64)

	mu      sync.Mutex
	pending [2][]byte
	skipped [2]int64
	closed  bool

	stop chan struct{}
	done chan struct{}
}

// NewOutputStream 은 모인 출력을 emit 으로 내보내는 스트림을 만든다. emit 은 한 고루틴에서 차례로 불린다 — skipped 는
// 그 조각 앞에서 상한을 넘어 버린 바이트 수다. Close 가 남은 것을 내보내고 멈춘다.
func NewOutputStream(emit func(stream int, data []byte, skipped int64)) *OutputStream {
	s := &OutputStream{emit: emit, stop: make(chan struct{}), done: make(chan struct{})}
	go s.loop()
	return s
}

func (s *OutputStream) loop() {
	defer close(s.done)
	ticker := time.NewTicker(streamFlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.flush()
		case <-s.stop:
			s.flush()
			return
		}
	}
}

func (s *OutputStream) flush() {
	for stream := range s.pending {
		s.mu.Lock()
		data, skipped := s.pending[stream], s.skipped[stream]
		s.pending[stream], s.skipped[stream] = nil, 0
		s.mu.Unlock()
		if len(data) > 0 || skipped > 0 {
			s.emit(stream, data, skipped)
		}
	}
}

// Close 는 남은 출력을 내보내고 멈춘다. 그 뒤에 들어오는 출력은 버린다. 여러 번 불러도 된다.
func (s *OutputStream) Close() {
	s.mu.Lock()
	closed := s.closed
	s.closed = true
	s.mu.Unlock()
	if !closed {
		close(s.stop)
	}
	<-s.done
}

func (s *OutputStream) write(stream int, data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(data) == 0 {
		return
	}
	pending := append(s.pending[stream], data...)
	if over := len(pending) - streamPendingLimit; over > 0 {
		s.skipped[stream] += int64(over)
		pending = append([]byte(nil), pending[over:]...)
	}
	s.pending[stream] = pending
}

// Writer 는 그 스트림(StreamStdout·StreamStderr)으로 들어가는 쓰기다. 실패하지 않는다.
func (s *OutputStream) Writer(stream int) io.Writer {
	return streamWriter{s, stream}
}

type streamWriter struct {
	s      *OutputStream
	stream int
}

func (w streamWriter) Write(data []byte) (int, error) {
	w.s.write(w.stream, data)
	return len(data), nil
}

type outputStreamKey struct{}

// WithOutputStream 은 ctx 로 도는 명령(Capture·CaptureAsRoot)의 출력을 stream 으로도 흘리게 한다.
func WithOutputStream(ctx context.Context, stream *OutputStream) context.Context {
	return context.WithValue(ctx, outputStreamKey{}, stream)
}

// OutputStreamFrom 은 ctx 에 단 출력 스트림이다(없으면 nil).
func OutputStreamFrom(ctx context.Context) *OutputStream {
	stream, _ := ctx.Value(outputStreamKey{}).(*OutputStream)
	return stream
}

// streamWriters 는 capture 가 출력을 함께 흘릴 stdout·stderr 쓰기다. ctx 에 스트림이 없으면 둘 다 nil 이다.
func streamWriters(ctx context.Context) [2]io.Writer {
	stream := OutputStreamFrom(ctx)
	if stream == nil {
		return [2]io.Writer{}
	}
	return [2]io.Writer{stream.Writer(StreamStdout), stream.Writer(StreamStderr)}
}

// sudoGate 는 sudo 로 감싼 명령의 출력을, sudo 가 명령을 시작했다는 표식(OK 표식)이 stdout 에 지나간 뒤부터 흘린다.
// 그 앞의 것 — 로그인 설정의 출력, 바깥 셸의 표식, sudo 가 남긴 말(비밀번호가 필요하다 등) — 은 명령의 출력이 아니다
// (최종 결과는 지금처럼 표식만 걷어 낸다). stderr 는 표식이 지나간 뒤부터 흘린다. secret 이 있으면 흘리는 출력에서
// 가린다(scrubSecret 과 같은 규칙).
type sudoGate struct {
	marker []byte

	mu     sync.Mutex
	seen   []byte
	open   bool
	shut   bool
	stdout *scrubber
	stderr *scrubber
}

func newSudoGate(stream *OutputStream, marker, secret string) *sudoGate {
	if stream == nil {
		return nil
	}
	return &sudoGate{
		marker: []byte(marker),
		stdout: &scrubber{w: stream.Writer(StreamStdout), secret: []byte(secret)},
		stderr: &scrubber{w: stream.Writer(StreamStderr), secret: []byte(secret)},
	}
}

// writers 는 capture 에 넘길 stdout·stderr 쓰기다. 스트림이 없으면(g 가 nil) 둘 다 nil 이다.
func (g *sudoGate) writers() [2]io.Writer {
	if g == nil {
		return [2]io.Writer{}
	}
	return [2]io.Writer{gateWriter{g.writeStdout}, gateWriter{g.writeStderr}}
}

func (g *sudoGate) writeStdout(data []byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	switch {
	case g.shut:
	case g.open:
		g.stdout.Write(data)
	default:
		g.seen = append(g.seen, data...)
		if at := bytes.Index(g.seen, g.marker); at >= 0 {
			g.open = true
			rest := g.seen[at+len(g.marker):]
			g.seen = nil
			g.stdout.Write(rest)
		} else if len(g.seen) > sudoGateLimit {
			g.shut, g.seen = true, nil
		}
	}
}

func (g *sudoGate) writeStderr(data []byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.open {
		g.stderr.Write(data)
	}
}

// finish 는 가리느라 붙잡아 둔 끝을 마저 흘린다. 명령이 끝난 뒤에 부른다.
func (g *sudoGate) finish() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.open {
		g.stdout.flush()
		g.stderr.flush()
	}
}

type gateWriter struct{ write func([]byte) }

func (w gateWriter) Write(data []byte) (int, error) {
	w.write(data)
	return len(data), nil
}

// scrubber 는 흘리는 출력에서 secret 을 *** 로 가린다. secret 이 조각 경계에 걸쳐도 가리도록 끝의 len(secret)-1 바이트는
// 다음 조각이 올 때까지 붙잡아 둔다(flush 가 마저 흘린다). 아주 짧은 값은 가리지 않는다(scrubSecret 과 같다).
type scrubber struct {
	w      io.Writer
	secret []byte
	carry  []byte
}

func (s *scrubber) Write(data []byte) {
	if len(s.secret) < 4 {
		_, _ = s.w.Write(data)
		return
	}
	joined := bytes.ReplaceAll(append(s.carry, data...), s.secret, []byte("***"))
	keep := min(len(s.secret)-1, len(joined))
	s.carry = append([]byte(nil), joined[len(joined)-keep:]...)
	_, _ = s.w.Write(joined[:len(joined)-keep])
}

func (s *scrubber) flush() {
	if len(s.carry) > 0 {
		_, _ = s.w.Write(s.carry)
		s.carry = nil
	}
}
