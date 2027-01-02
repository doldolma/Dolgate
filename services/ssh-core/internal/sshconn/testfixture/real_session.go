//go:build !windows

package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"syscall"

	"github.com/creack/pty"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// serveRealSession 은 root 를 홈으로 진짜 셸·명령·SFTP 를 준다. 이 컴퓨터에서 도는 것이므로 환경은 넘겨받지 않는다 —
// 시험이 개발자의 셸 설정이나 tmux 서버에 닿지 않게 한다.
func serveRealSession(newChannel ssh.NewChannel, root string) {
	channel, requests, err := newChannel.Accept()
	if err != nil {
		return
	}
	env := []string{
		"HOME=" + root, "TMUX_TMPDIR=" + root, "USER=test", "SHELL=/bin/bash", "PS1=$ ",
		"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8", "TERM=xterm-256color",
	}
	var terminal *os.File
	var size *pty.Winsize

	start := func(args ...string) bool {
		command := exec.Command("/bin/bash", args...)
		command.Env, command.Dir = env, root
		if size == nil {
			command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			input, pipeErr := command.StdinPipe()
			if pipeErr != nil {
				return false
			}
			command.Stdout, command.Stderr = channel, channel.Stderr()
			if command.Start() != nil {
				return false
			}
			go func() {
				_, _ = io.Copy(input, channel)
				_ = input.Close()
			}()
			go finish(channel, command)
			return true
		}
		opened, startErr := pty.StartWithSize(command, size)
		if startErr != nil {
			return false
		}
		terminal = opened
		go func() {
			_, _ = io.Copy(opened, channel)
			_ = opened.Close() // 클라이언트가 떠나면 셸도 끝난다.
		}()
		go func() {
			_, _ = io.Copy(channel, opened)
			finish(channel, command)
		}()
		return true
	}

	for request := range requests {
		ok := true
		switch request.Type {
		case "env":
			var variable struct{ Name, Value string }
			if ssh.Unmarshal(request.Payload, &variable) == nil {
				env = append(env, variable.Name+"="+variable.Value)
			}
		case "pty-req":
			var wanted struct {
				Term                         string
				Columns, Rows, Width, Height uint32
				Modes                        string
			}
			_ = ssh.Unmarshal(request.Payload, &wanted)
			size = &pty.Winsize{Cols: uint16(wanted.Columns), Rows: uint16(wanted.Rows)}
		case "window-change":
			var wanted struct{ Columns, Rows, Width, Height uint32 }
			if ssh.Unmarshal(request.Payload, &wanted) == nil && terminal != nil {
				_ = pty.Setsize(terminal, &pty.Winsize{Cols: uint16(wanted.Columns), Rows: uint16(wanted.Rows)})
			}
		case "shell":
			ok = start("--noprofile", "--norc", "-i")
		case "exec":
			var wanted struct{ Command string }
			_ = ssh.Unmarshal(request.Payload, &wanted)
			ok = start("-c", wanted.Command)
		case "subsystem":
			server, serverErr := sftp.NewServer(channel, sftp.WithServerWorkingDirectory(root))
			if ok = serverErr == nil; ok {
				go func() {
					_ = server.Serve()
					_ = channel.Close()
				}()
			}
		default:
			ok = false
		}
		if request.WantReply {
			_ = request.Reply(ok, nil)
		}
	}
}

func finish(channel ssh.Channel, command *exec.Cmd) {
	var status struct{ Code uint32 }
	if err := command.Wait(); err != nil {
		status.Code = 1
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() > 0 {
			status.Code = uint32(exit.ExitCode())
		}
	}
	_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(&status))
	_ = channel.Close()
}
