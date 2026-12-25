package sshcmd

import (
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// 취소·시간 초과한 명령을 원격에서 멈추는 길.
//
// SSH 의 멈춤 신호(signal)만으로는 모자란다. 그 신호를 무시하는 서버가 있고(Tailscale SSH), 받는 서버(OpenSSH)도 명령이 속한
// 프로세스 묶음에만 보내서, 묶음을 따로 만드는 명령(timeout 등)과 root 로 도는 명령은 남는다 — 바깥 셸만 끝나 멈춘 것처럼 보인다.
// 그래서 같은 연결의 다른 채널로 그 명령과 자식들을 직접 찾아 멈춘다.

const runMarkPrefix = "dolgate-run-"

// stopLimit 은 원격 명령을 찾아 멈추는 데 주는 시간이다. 답하지 않는 서버를 오래 기다리지 않는다.
const stopLimit = 3 * time.Second

// stoppable 은 command 를 나중에 찾을 수 있게 감싼다. 바깥 sh 가 명령이 끝날 때까지 부모로 남고, 그 인자에 mark 가 있어 프로세스
// 목록에 보인다. 표식은 앞에 둔다 — 목록의 줄을 자르는 ps 가 있다. 출력·입력·종료 코드는 그대로다(신호로 죽은 명령이면 바깥 sh 가
// stderr 에 "Terminated" 같은 한 줄을 덧붙인다).
func stoppable(command, mark string) string {
	return "sh -c " + QuotePosix(": "+runMarkPrefix+mark+"\n"+command+"\nexit $?")
}

// stopScript 는 표식($1$2)이 있는 명령과 그 자식들에게 SIGTERM 을 보내고, 끝나기를 1초까지 기다린 뒤 "left:" 와 남은 PID 를
// 찍는다. 찾은 것이 없으면 아무것도 찍지 않는다. 표식을 나눠 받는 것은 이 스크립트가 자신을 찾지 않게 하려는 것이다. 남았는지는
// 프로세스 목록으로 본다 — kill -0 은 권한이 없는 것과 끝난 것을 가르지 못한다.
const stopScript = `all() { ps -A -ww -o pid= -o ppid= -o stat= -o args= 2>/dev/null || ps -o pid,ppid,stat,args; }
run=$(all | awk -v a="$1" -v b="$2" '
$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ { pid[++n] = $1; parent[n] = $2; if (index($0, a b)) found[$1] }
END {
	do {
		more = 0
		for (i = 1; i <= n; i++) if (!(pid[i] in found) && (parent[i] in found)) { found[pid[i]]; more = 1 }
	} while (more)
	for (p in found) printf "%s ", p
}')
[ "$run" ] || exit 0
kill -TERM $run 2>/dev/null
n=0
while
	left=$(all | awk -v run="$run" 'BEGIN { split(run, p, " "); for (i in p) ours[p[i]] } ($1 in ours) && $3 !~ /^Z/ { printf " %s", $1 }')
	[ "$left" ] && [ $n -lt 10 ]
do
	sleep 0.1 2>/dev/null || sleep 1
	n=$((n + 1))
done
echo "left:$left"`

// stopRemote 는 mark 로 띄운 명령을 멈춘다. sudo 로 띄운 명령이면 같은 sudo(와 그 입력)로 부른다. 모두 끝난 것을 봤으면 stopped 다.
// 찾아보지 못했거나(ps 가 없다, 채널을 더 못 연다) 이미 끝나 찾은 것이 없으면 found 가 거짓이다.
func stopRemote(client *ssh.Client, mark, sudo string, stdin []byte) (stopped, found bool) {
	half := len(mark) / 2
	script := "sh -c " + QuotePosix(stopScript) + " sh " + runMarkPrefix + mark[:half] + " " + mark[half:]
	if sudo != "" {
		script = "sh -lc " + QuotePosix(sudo+" -- "+script)
	}
	out, _, err := RunWithInputWithTimeout(client, script, stdin, stopLimit)
	if err != nil {
		return false, false
	}
	left, found := strings.CutPrefix(strings.TrimSpace(string(out)), "left:")
	return found && left == "", found
}
