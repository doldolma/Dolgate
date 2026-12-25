package sshcmd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// syncBuffer 는 쓰는 쪽과 읽는 쪽이 다른 고루틴일 때 쓰는 버퍼다.
//
// Bytes 는 **복사본**을 돌려준다. 내부 슬라이스를 그대로 넘기면 호출자가 읽는 동안 복사 고루틴이
// 같은 배열에 이어 써서, 잠금을 둔 의미가 없어진다.
type syncBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *syncBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.buffer.Bytes()...)
}

func QuotePosix(value string) string {
	if value == "" {
		return "''"
	}
	return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'"
}

func Run(client *ssh.Client, command string) ([]byte, []byte, error) {
	return RunWithTimeout(client, command, 0)
}

func RunWithTimeout(
	client *ssh.Client,
	command string,
	timeout time.Duration,
) ([]byte, []byte, error) {
	return RunWithInputWithTimeout(client, command, nil, timeout)
}

func RunWithInputWithTimeout(
	client *ssh.Client,
	command string,
	stdin []byte,
	timeout time.Duration,
) ([]byte, []byte, error) {
	session, err := openSession(client, timeout)
	if err != nil {
		return nil, nil, err
	}
	defer session.Close()

	// 잠금이 있는 버퍼를 쓴다.
	//
	// 시간이 초과되면 아래에서 세션을 닫고 **곧바로** 지금까지의 출력을 돌려주는데, 그 시점에도
	// x/crypto 의 복사 고루틴은 아직 이 버퍼에 쓰고 있다. 평범한 bytes.Buffer 로 읽으면 그것이
	// 데이터 경쟁이다(-race 가 실제로 잡는다) — 잘린 출력이나 패닉으로 이어질 수 있다.
	//
	// 출력을 포기하지 않는 이유: 시간 초과의 원인이 대개 그 부분 출력에 적혀 있다(mosh 부트스트랩이
	// stderr 를 그대로 사용자에게 보여 준다).
	var stdout syncBuffer
	var stderr syncBuffer
	session.Stdout = &stdout
	session.Stderr = &stderr
	if stdin != nil {
		session.Stdin = bytes.NewReader(stdin)
	}

	if timeout <= 0 {
		err = session.Run(command)
		return stdout.Bytes(), stderr.Bytes(), err
	}

	done := make(chan error, 1)
	go func() {
		done <- session.Run(command)
	}()

	select {
	case err = <-done:
		return stdout.Bytes(), stderr.Bytes(), err
	case <-time.After(timeout):
		_ = session.Close()
		err = fmt.Errorf("command timed out after %s", timeout)
		return stdout.Bytes(), stderr.Bytes(), err
	}
}

// openSession 은 보조 채널을 연다. 채널을 열어 달라는 말에도 답하지 않는 서버가 있어, timeout(0 이하면 없음)을 넘기면 끝낸다 —
// 늦게 열린 채널은 닫는다.
func openSession(client *ssh.Client, timeout time.Duration) (*ssh.Session, error) {
	if timeout <= 0 {
		return client.NewSession()
	}
	type result struct {
		session *ssh.Session
		err     error
	}
	opened := make(chan result, 1)
	go func() {
		session, err := client.NewSession()
		opened <- result{session, err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case done := <-opened:
		return done.session, done.err
	case <-timer.C:
		go func() {
			if late := <-opened; late.session != nil {
				_ = late.session.Close()
			}
		}()
		return nil, fmt.Errorf("the server did not open a channel within %s", timeout)
	}
}

// Capture 는 새 exec 채널에서 command 를 돌려 stdout·stderr 를 스트림마다 앞 headLimit 바이트, 끝
// tailLimit 바이트, 정확한 전체 길이로 담는다(OutputCapture). 길이를 세므로 상한에 딱 맞은 출력과 잘린
// 출력이 갈린다(CapturedOutput.Truncated). ctx 에 출력 스트림이 있으면(WithOutputStream) 출력을 그리로도 흘린다.
// 취소·시간 초과면 원격 명령에 멈추라고 알린 뒤 이 채널만 닫는다(NewSession 을 기다리는 중이어도 그렇다).
func Capture(ctx context.Context, client *ssh.Client, command string, headLimit, tailLimit int) (CapturedOutput, CapturedOutput, error) {
	return capture(ctx, client, command, nil, headLimit, tailLimit, streamWriters(ctx))
}

// cancelGrace 는 취소·시간 초과 때 멈추라는 신호(SSH signal)를 보낸 뒤 원격 명령이 끝나기를 기다리는 시간이다. 신호를
// 받은 명령은 대개 곧바로 끝나고 그 소식이 한 번 오가는 사이에 온다. 그 신호를 받지 않는 서버도 있다 — 그때는 이만큼만
// 기다린 뒤 채널을 닫는다(예전과 같다: 명령은 돌다가 출력을 쓰려 할 때 끝날 수 있다). 취소한 쪽이 오래 기다리지 않게 짧게
// 둔다.
const cancelGrace = 500 * time.Millisecond

// StoppedError 는 취소·시간 초과로 그만둔 명령이다. 문구는 그 원인(ctx 의 오류) 그대로다. Stopped 면 멈추라는 신호를
// 보낸 뒤 원격 명령이 끝난 것까지 확인했다 — 아니면 원격에서 아직 돌고 있을 수 있다.
type StoppedError struct {
	Cause   error
	Stopped bool
}

func (e *StoppedError) Error() string { return e.Cause.Error() }
func (e *StoppedError) Unwrap() error { return e.Cause }

// capture 는 Capture 와 같되 원격 명령의 입력(stdin)을 줄 수 있고(nil 이면 입력은 곧바로 끝난다), 출력을 함께 흘릴
// 쓰기(tee — stdout, stderr; nil 이면 안 흘린다)를 받는다.
func capture(ctx context.Context, client *ssh.Client, command string, stdin []byte, headLimit, tailLimit int, tee [2]io.Writer) (CapturedOutput, CapturedOutput, error) {
	if ctx.Err() != nil {
		return CapturedOutput{}, CapturedOutput{}, ctx.Err()
	}
	out, errout := NewOutputCapture(headLimit, tailLimit), NewOutputCapture(headLimit, tailLimit)
	done := make(chan error, 1)
	go func() {
		s, err := client.NewSession()
		if err != nil {
			done <- err
			return
		}
		defer s.Close()
		if ctx.Err() != nil {
			done <- ctx.Err()
			return
		}
		finished := make(chan struct{})
		stop := context.AfterFunc(ctx, func() {
			// 먼저 멈추라고 알린다. 닫기만 하면 출력 없이 도는 명령(sleep 등)은 원격에 남는다.
			_ = s.Signal(ssh.SIGTERM)
			select {
			case <-finished:
			case <-time.After(cancelGrace):
			}
			_ = s.Close()
		})
		defer stop()
		s.Stdout, s.Stderr = withTee(out, tee[0]), withTee(errout, tee[1])
		if stdin != nil {
			s.Stdin = bytes.NewReader(stdin)
		}
		err = s.Run(command)
		close(finished)
		done <- err
	}()
	var err error
	select {
	case err = <-done:
	case <-ctx.Done():
		// 멈추라는 신호를 보냈다(위 AfterFunc). 그 사이에 끝나면 원격 명령도 멈춘 것이다.
		stopped := false
		select {
		case runErr := <-done:
			var exitError *ssh.ExitError
			stopped = errors.As(runErr, &exitError)
		case <-time.After(cancelGrace + time.Second):
		}
		err = &StoppedError{Cause: ctx.Err(), Stopped: stopped}
	}
	return out.Snapshot(), errout.Snapshot(), err
}

func withTee(capture io.Writer, tee io.Writer) io.Writer {
	if tee == nil {
		return capture
	}
	return io.MultiWriter(capture, tee)
}
