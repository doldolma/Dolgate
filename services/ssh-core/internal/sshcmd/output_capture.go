package sshcmd

import "sync"

// OutputCapture 는 한 출력 스트림을 앞부분(head)·끝부분(tail)·전체 길이(total)로 담는 io.Writer 다.
//
// 앞부분은 BoundedBuffer 처럼 처음 headLimit 바이트를, 끝부분은 마지막 tailLimit 바이트를 도는 고리
// 버퍼에 담고, 전체 길이는 담지 못하고 버린 것까지 센다. 긴 출력의 오류·요약은 대개 끝에 있다 — 앞만
// 남기면 그것을 잃고, 얼마나 버렸는지도 모른다.
//
// **바이트 그대로 담는다**(UTF-8 글자 경계를 보지 않는다). 앞부분이 글자 가운데서 끝날 수 있듯 끝부분도
// 글자 가운데서 시작할 수 있다. 문자열로 바꿔 JSON 에 실으면 encoding/json 이 그 떨어진 조각 바이트를
// 바이트마다 U+FFFD 로 바꾼다 — 앞부분 끝과 같은 처리다. 보여 주는 쪽(MCP)은 끝부분의 첫 16KiB 를 원문
// 기준으로(가리기로 글이 줄어도 그대로) 보여 주지 않으므로 그 글자는 보이지 않는다.
type OutputCapture struct {
	mu        sync.Mutex
	headLimit int
	tailLimit int
	head      []byte
	// tail 은 다 차기 전에는 앞에서부터 채우고(len < tailLimit), 다 차면 next 자리부터 덮어쓰는 고리다.
	tail []byte
	// next 는 다 찬 고리에서 가장 오래된 바이트의 자리다(= 다음에 쓸 자리). 다 차기 전에는 0 이다.
	next  int
	total int64
}

// CapturedOutput 은 OutputCapture 가 담은 것의 사본이다.
type CapturedOutput struct {
	// Head 는 스트림의 처음 headLimit 바이트다(더 짧으면 전부).
	Head []byte
	// Tail 은 스트림의 마지막 tailLimit 바이트다(더 짧으면 전부). 스트림이 짧으면 Head 와 겹친다.
	Tail []byte
	// Total 은 스트림에 실제로 쓰인 바이트 수다(버린 것까지).
	Total int64
}

// NewOutputCapture 는 앞 headLimit 바이트와 끝 tailLimit 바이트를 담는 캡처를 만든다. 0 이하의 상한은
// 그쪽을 담지 않는다는 뜻이다(그래도 쓰기는 받고 길이는 센다).
func NewOutputCapture(headLimit, tailLimit int) *OutputCapture {
	return &OutputCapture{headLimit: headLimit, tailLimit: tailLimit}
}

func (c *OutputCapture) Write(chunk []byte) (int, error) {
	// 받은 길이를 그대로 답한다 — 짧게 답하면 io.Copy 가 ErrShortWrite 로 복사를 멈춘다
	// (BoundedBuffer 와 같은 이유).
	written := len(chunk)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.total += int64(written)
	if room := c.headLimit - len(c.head); room > 0 {
		c.head = append(c.head, chunk[:min(room, len(chunk))]...)
	}
	c.keepTail(chunk)
	return written, nil
}

// keepTail 은 chunk 를 끝부분 고리에 넣는다. 잠금은 호출자가 쥐고 있다.
func (c *OutputCapture) keepTail(chunk []byte) {
	limit := c.tailLimit
	switch {
	case limit <= 0:
		return
	case len(chunk) >= limit:
		// 이 조각만으로 고리가 다 찬다 — 그 마지막 limit 바이트만 남는다.
		c.tail = append(c.tail[:0], chunk[len(chunk)-limit:]...)
		c.next = 0
		return
	case len(c.tail) < limit:
		room := limit - len(c.tail)
		if len(chunk) <= room {
			c.tail = append(c.tail, chunk...)
			return
		}
		// 이번에 다 찬다. 가장 오래된 바이트는 0 번 자리이고, 남은 것은 그 자리부터 덮어쓴다.
		c.tail = append(c.tail, chunk[:room]...)
		chunk = chunk[room:]
	}
	n := copy(c.tail[c.next:], chunk)
	copy(c.tail, chunk[n:])
	c.next = (c.next + len(chunk)) % limit
}

// Snapshot 은 지금까지 담은 것의 사본을 돌려준다. 이후의 쓰기는 돌려준 값을 바꾸지 않는다 — 시간이
// 초과되어 아직 복사 고루틴이 쓰고 있을 때도 읽을 수 있다(앞부분·끝부분·길이가 한 시점의 것이다).
func (c *OutputCapture) Snapshot() CapturedOutput {
	if c == nil {
		return CapturedOutput{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	tail := make([]byte, 0, len(c.tail))
	tail = append(tail, c.tail[c.next:]...)
	tail = append(tail, c.tail[:c.next]...)
	return CapturedOutput{
		Head:  append([]byte(nil), c.head...),
		Tail:  tail,
		Total: c.total,
	}
}

// Truncated 는 스트림이 앞부분 상한을 넘었다는 뜻이다 — Head 가 스트림 전부가 아니다.
func (o CapturedOutput) Truncated() bool {
	return o.Total > int64(len(o.Head))
}

// HostCommandStream 은 run_command(AI 조회 도구·MCP)가 돌려주는 한 스트림이다.
type HostCommandStream struct {
	// Text 는 스트림의 앞부분이다(상한까지). 예전부터의 stdout/stderr 그대로다.
	Text string
	// Truncated 는 스트림이 상한을 넘어 Text 가 전부가 아니라는 뜻이다.
	Truncated bool
	// Tail 과 Bytes 는 Truncated 일 때만 채운다 — 스트림의 마지막 부분과 실제 전체 바이트 수.
	Tail  string
	Bytes int64
}

// Stream 은 담은 스트림을 run_command 결과 모양으로 바꾼다. 상한을 넘은 스트림만 끝부분과 전체 길이를
// 싣는다 — 다 담은 스트림은 Text 가 전부다.
func (o CapturedOutput) Stream() HostCommandStream {
	stream := HostCommandStream{Text: string(o.Head)}
	if o.Truncated() {
		stream.Truncated = true
		stream.Tail = string(o.Tail)
		stream.Bytes = o.Total
	}
	return stream
}

// HostCommandResult 는 보조 채널에서 돌린 명령(run_command)의 결과다.
type HostCommandResult struct {
	Stdout HostCommandStream
	Stderr HostCommandStream
	// ExitCode 는 원격 명령의 종료 코드다. 종료 코드를 얻지 못했으면 -1 이다.
	ExitCode int
}

// Truncated 는 어느 한 스트림이라도 상한에서 잘렸는가다(결과 payload 의 truncated).
func (r HostCommandResult) Truncated() bool {
	return r.Stdout.Truncated || r.Stderr.Truncated
}
