package sshcmd

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/ssh"
)

// ErrSudoPasswordUnavailable 는 이 세션에 되물릴 비밀번호가 없다는 뜻이다(키·에이전트로
// 붙었거나, 이미 한 번 틀려서 다시 시도하지 않기로 한 경우).
var ErrSudoPasswordUnavailable = errors.New("sudo password unavailable")

// ErrSudoRefused 는 sudo 가 명령을 **시작조차 하지 않았다**는 뜻이다 — 되물린 비밀번호가
// 거절됐다. 호출자는 이 세션에서 다시 내밀지 말아야 한다(pam_faillock 이 계정을 잠근다).
var ErrSudoRefused = errors.New("sudo refused the replayed password")

// SudoInvocation 은 sudo 로 감싼 스크립트와, 그 sudo 가 실제로 통했는지 가리는 표식이다.
type SudoInvocation struct {
	Script string
	// OKMarker 는 sudo 가 명령을 시작했을 때만 stdout 맨 앞에 찍힌다.
	//
	// **"출력이 비었다" 로는 가릴 수 없기 때문이다.** 컨테이너가 하나도 없는 호스트의
	// `docker ps -a` 도 정상적으로 아무것도 찍지 않는다 — 그것을 거절로 읽으면 멀쩡한 호스트의
	// sudo 를 영영 막아 버린다(그리고 화면은 "다시 받는 중" 에서 못 빠져나온다).
	OKMarker string
}

// BuildSudoCommand 는 명령을 `sudo -S` 로 감싸고 비밀번호를 **stdin 으로** 흘린다.
//
// 왜 인자가 아니라 stdin 인가: 명령줄에 비밀번호를 넣으면 원격의 프로세스 목록(`ps`)과 감사
// 로그에 그대로 남는다. 히어독으로 넘기면 우리 exec 채널의 데이터일 뿐이라 어디에도 인자로
// 찍히지 않는다. 구분자에는 난수를 넣어 비밀번호에 어떤 문자가 들어와도 끝을 오인하지 않게 한다.
//
// -p 에 빈 문자열을 주는 것은 프롬프트를 지우기 위해서다 — 지우지 않으면
// "[sudo] password for …" 가 stdout 에 섞여 파서가 그것을 결과의 첫 줄로 읽는다.
func BuildSudoCommand(command, password string) (SudoInvocation, error) {
	if password == "" {
		return SudoInvocation{}, ErrSudoPasswordUnavailable
	}
	nonce, err := newNonce()
	if err != nil {
		return SudoInvocation{}, err
	}
	heredoc := "__DOLGATE_SUDO_" + nonce + "__"
	okMarker := "__DOLGATE_SUDO_OK_" + nonce + "__"
	// 비밀번호에 줄바꿈이 있으면 sudo 는 첫 줄만 읽는다 — 여기서 잘라 뒷줄이 명령으로
	// 흘러 들어가지 않게 한다.
	line := password
	if index := strings.IndexAny(line, "\r\n"); index >= 0 {
		line = line[:index]
	}
	// 표식을 **명령보다 먼저** 찍는다. 비밀번호가 거절되면 sudo 는 sh 를 띄우지도 않으므로
	// 표식이 아예 오지 않는다.
	inner := "printf %s " + QuotePosix(okMarker) + "; " + command
	return SudoInvocation{
		Script: fmt.Sprintf(
			"sudo -S -p '' sh -c %s <<'%s'\n%s\n%s",
			QuotePosix(inner),
			heredoc,
			line,
			heredoc,
		),
		OKMarker: okMarker,
	}, nil
}

// StripSudoMarker 는 표식을 걷어내고 원래 출력을 돌려준다. 표식이 없으면 sudo 가 명령을
// 시작하지 못한 것이다(ok=false).
func StripSudoMarker(output []byte, marker string) ([]byte, bool) {
	if !bytes.HasPrefix(output, []byte(marker)) {
		return nil, false
	}
	return output[len(marker):], true
}

// ErrSudoNotStarted 는 로그인 셸이 우리 명령을 돌리지 않았다는 뜻이다 — 로그인 설정이 다른 셸로 갈아타는 호스트
// (.profile 의 `exec zsh` 등)가 그렇다. sudo 도 명령도 돌지 않았고, 비밀번호도 보내지 않았다(보내면 그 셸이 비밀번호를
// 명령으로 읽는다).
var ErrSudoNotStarted = errors.New("sudo not started: the login shell did not run the command")

// CaptureAsRoot 는 command 를 root 로 돌린다(MCP run_command 의 sudo). 출력·종료 코드·오류는 Capture 와
// 같고, sudo 가 명령을 시작하지 못했으면 ErrSudoPasswordUnavailable·ErrSudoRefused·ErrSudoNotStarted 를 sudo 가 남긴
// 출력과 함께 돌려준다.
//
// 먼저 비밀번호 없이(sudo -n) 해 본다. 비밀번호 없이 sudo 를 허용한 호스트(NOPASSWD)는 이것으로 끝나고, 그때는
// 비밀번호를 아예 보내지 않는다 — sudo 가 읽지 않은 비밀번호는 명령의 입력으로 흘러간다. sudo -n 이 "비밀번호가
// 필요하다"(종료 코드 1)로 끝났을 때만 take 가 주는 비밀번호를 stdin 으로 **한 번** 넣는다(sudo -S). 다른 까닭으로
// 끝났으면(sudo 가 없다 등) 그 결과를 그대로 돌려준다. 명령줄에 넣지 않는 것은 원격의 프로세스 목록에 남지 않게 하려는
// 것이다. 결과(받아들임·거절·모름)는 take 가 준 시도에 알린다 — 틀린 비밀번호를 되풀이하면 pam_faillock 이 계정을
// 잠그므로, 기억(SudoMemory)이 같은 비밀번호를 다시 내밀지 않는다.
//
// 두 가지 표식으로 가린다. 바깥 셸이 sudo 를 부르기 전에 찍는 표식이 없으면 로그인 셸이 우리 명령을 돌리지 않은
// 것이다(ErrSudoNotStarted) — 그때 비밀번호를 보내면 그 셸이 비밀번호를 명령으로 읽는다. root 셸이 명령보다 먼저 찍는
// 표식이 없으면 sudo 가 명령을 시작하지 않은 것이다 — 그래서 두 번째 시도가 명령을 두 번 돌리는 일은 없다. 표식이
// 오기 전에 시간이 다 되거나 채널이 끊기면 다시 시도하지 않고 그 오류를 돌려준다(명령이 돌았는지 알 수 없다).
func CaptureAsRoot(
	ctx context.Context,
	client *ssh.Client,
	command string,
	take func(context.Context) (string, *SudoAttempt),
	headLimit, tailLimit int,
) (CapturedOutput, CapturedOutput, error) {
	nonce, err := newNonce()
	if err != nil {
		return CapturedOutput{}, CapturedOutput{}, err
	}
	ran := "__DOLGATE_SUDO_RUN_" + nonce + "__"
	marker := "__DOLGATE_SUDO_OK_" + nonce + "__"
	// 출력 스트림이 있으면 시도마다 sudo 가 명령을 시작한 뒤의 출력만 흘린다(sudoGate). 비밀번호를 넣은 시도는 그
	// 비밀번호를 가려 흘린다.
	stream := OutputStreamFrom(ctx)
	run := func(sudo string, stdin []byte, secret string) (CapturedOutput, CapturedOutput, bool, bool, error) {
		gate := newSudoGate(stream, marker, secret)
		stdout, stderr, runErr := capture(ctx, client, rootScript(sudo, ran, marker, command), sudo, stdin, headLimit, tailLimit, gate.writers())
		gate.finish()
		stdout, reached := stripCapturedMarker(stdout, ran)
		stdout, started := stripCapturedMarker(stdout, marker)
		return stdout, stderr, reached, started, runErr
	}

	stdout, stderr, reached, started, runErr := run("sudo -n", nil, "")
	if started || !exited(runErr) {
		return stdout, stderr, runErr
	}
	if !reached {
		return stdout, stderr, ErrSudoNotStarted
	}
	if !needsPassword(runErr) {
		return stdout, stderr, runErr
	}
	secret, attempt := "", (*SudoAttempt)(nil)
	if take != nil {
		secret, attempt = take(ctx)
	}
	// 줄바꿈 뒤는 sudo 가 읽지 않고 명령의 입력으로 흘러간다 — 첫 줄만 보낸다.
	if index := strings.IndexAny(secret, "\r\n"); index >= 0 {
		secret = secret[:index]
	}
	if secret == "" {
		attempt.Done(SudoUnknown)
		return stdout, stderr, ErrSudoPasswordUnavailable
	}
	stdout, stderr, _, started, runErr = run("sudo -S -p ''", []byte(secret+"\n"), secret)
	// 비밀번호가 어딘가에 되비쳐 나왔으면(명령이 stdin 을 읽었다 등) 가린다 — 이 출력은 에이전트에게 간다.
	stdout, stderr = scrubSecret(stdout, secret), scrubSecret(stderr, secret)
	if started {
		attempt.Done(SudoAccepted)
		return stdout, stderr, runErr
	}
	if !exited(runErr) {
		attempt.Done(SudoUnknown)
		return stdout, stderr, runErr
	}
	attempt.Done(SudoRefused)
	return stdout, stderr, ErrSudoRefused
}

// rootScript 는 exec 채널에 보낼 스크립트다 — 바깥 로그인 셸이 ran 표식을 찍고 sudo 를 부르고, sudo 로 띄운 셸이 marker
// 표식을 찍고 나서 command 를 로그인 셸로 돌린다. marker 를 root 의 로그인 셸보다 먼저 찍으므로 로그인 설정이 무언가
// 출력해도 표식이 명령보다 앞선다. 바깥도 로그인 셸이다 — 보통 명령(RunHostCommandResult)과 같은 PATH 에서 sudo 를
// 찾는다.
func rootScript(sudo, ran, marker, command string) string {
	inner := "printf %s " + QuotePosix(marker) + "; exec sh -lc " + QuotePosix(command)
	return "sh -lc " + QuotePosix("printf %s "+QuotePosix(ran)+"; "+sudo+" -- sh -c "+QuotePosix(inner))
}

// needsPassword 는 sudo -n 이 비밀번호가 필요해서 끝났는가다. sudo 는 그때 1 로 끝난다(sudoers 에 없는 것도 1 이다 —
// 그 말은 비밀번호를 넣은 뒤 부른 쪽이 sudo 가 남긴 말로 가린다). sudo 가 없거나(127) 다른 까닭이면 비밀번호를 넣지
// 않는다.
func needsPassword(err error) bool {
	var exitError *ssh.ExitError
	return errors.As(err, &exitError) && exitError.ExitStatus() == 1
}

// scrubSecret 은 출력에 섞여 나온 비밀번호를 가린다. 아주 짧은 값은 가리지 않는다 — 출력 곳곳의 글자가 지워진다.
func scrubSecret(output CapturedOutput, secret string) CapturedOutput {
	if len(secret) < 4 {
		return output
	}
	hidden := []byte("***")
	output.Head = bytes.ReplaceAll(output.Head, []byte(secret), hidden)
	output.Tail = bytes.ReplaceAll(output.Tail, []byte(secret), hidden)
	return output
}

// newNonce 는 표식·구분자에 넣는 난수다. 명령 출력이나 비밀번호와 우연히 겹치지 않는다.
func newNonce() (string, error) {
	random := make([]byte, 12)
	if _, err := rand.Read(random); err != nil {
		return "", err
	}
	return hex.EncodeToString(random), nil
}

// exited 는 원격 프로세스가 끝나 종료 코드를 남겼는가다(0 이든 아니든). 시간 초과·채널 오류는 아니다.
func exited(err error) bool {
	var exitError *ssh.ExitError
	return err == nil || errors.As(err, &exitError)
}

// stripCapturedMarker 는 담은 stdout 에서 표식을 걷어낸다. 표식은 앞부분에 있다(바깥 로그인 설정이 앞에
// 무언가 찍었을 수는 있다). 표식이 없으면 sudo 가 명령을 시작하지 못한 것이다(ok=false).
func stripCapturedMarker(output CapturedOutput, marker string) (CapturedOutput, bool) {
	index := bytes.Index(output.Head, []byte(marker))
	if index < 0 {
		return output, false
	}
	cut := func(data []byte, at int) []byte {
		return append(append([]byte(nil), data[:at]...), data[at+len(marker):]...)
	}
	stripped := CapturedOutput{
		Head:  cut(output.Head, index),
		Tail:  output.Tail,
		Total: output.Total - int64(len(marker)),
	}
	// 짧은 출력이면 끝부분이 앞부분과 겹쳐 표식이 거기에도 있다.
	if at := bytes.Index(output.Tail, []byte(marker)); at >= 0 {
		stripped.Tail = cut(output.Tail, at)
	}
	return stripped, true
}
