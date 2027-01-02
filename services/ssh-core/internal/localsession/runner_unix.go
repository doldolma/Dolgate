//go:build !windows

package localsession

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"

	"dolssh/services/ssh-core/internal/protocol"
)

type unixPTYRunner struct {
	shellKind string
	// 기동 파일로 셸 통합을 이미 넣었는지. true 면 stdin 으로 타이핑하지 않는다.
	shellIntegrationPreinstalled bool
	command                      *exec.Cmd
	ptyFile                      *os.File
}

// ShellIntegrationPreinstalled 는 기동 파일(bash --init-file · zsh ZDOTDIR · fish vendor_conf.d)로
// 통합이 이미 들어갔는지다. 들어갔으면 타이핑하지 않는다 — 타이핑에 딸린 문제(한 줄 상한·echo
// 걷어내기·프롬프트 대기)가 통째로 없어진다.
func (r *unixPTYRunner) ShellIntegrationPreinstalled() bool {
	return r.shellIntegrationPreinstalled
}

func startPlatformLocalRunner(payload protocol.LocalConnectPayload, runtime localCommandRuntime) (sessionRunner, error) {
	cols, rows := normalizedSize(payload.Cols, payload.Rows)
	command := exec.Command(runtime.executablePath, runtime.args...)
	if runtime.login {
		// 이름이 "-" 로 시작하면 로그인 셸이다. 옵션은 셸마다 다르지만 이 약속은 모든 셸에 통하고, 모르는 셸은 그냥 지나친다.
		command.Args[0] = "-" + filepath.Base(runtime.executablePath)
	}
	command.Env = ensureUnixTerminalEnv(runtime.env)
	if runtime.workingDirectory != "" {
		command.Dir = runtime.workingDirectory
	}

	ptyFile, err := startInPTY(command, &pty.Winsize{
		Cols: uint16(cols),
		Rows: uint16(rows),
	})
	if err != nil {
		return nil, fmt.Errorf("local shell pty start failed: %w", err)
	}

	return &unixPTYRunner{
		shellKind:                    runtime.shellKind,
		shellIntegrationPreinstalled: runtime.shellIntegrationPreinstalled,
		command:                      command,
		ptyFile:                      ptyFile,
	}, nil
}

// startInPTY 는 pty.StartWithSize 와 같되, 커널이 글자를 UTF-8 로 세게 한 뒤 시작한다. 그러지 않으면 cat·read 처럼 커널이
// 줄을 편집하는 곳에서 지우기가 한글 한 글자가 아니라 한 바이트만 지운다. 셸은 시작할 때의 설정을 기억해 두었다가 명령마다
// 되돌려 놓으므로, 시작한 뒤에 켜면 늦다.
func startInPTY(command *exec.Cmd, size *pty.Winsize) (*os.File, error) {
	ptyFile, ttyFile, err := pty.Open()
	if err != nil {
		return nil, err
	}
	defer ttyFile.Close()
	if err := pty.Setsize(ptyFile, size); err != nil {
		_ = ptyFile.Close()
		return nil, err
	}
	// 켜지 못해도 터미널은 열려야 한다.
	if termios, err := unix.IoctlGetTermios(int(ttyFile.Fd()), ioctlGetTermios); err == nil {
		termios.Iflag |= unix.IUTF8
		_ = unix.IoctlSetTermios(int(ttyFile.Fd()), ioctlSetTermios, termios)
	}

	command.Stdin, command.Stdout, command.Stderr = ttyFile, ttyFile, ttyFile
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := command.Start(); err != nil {
		_ = ptyFile.Close()
		return nil, err
	}
	return ptyFile, nil
}

func resolveLocalRuntime(payload protocol.LocalConnectPayload) (localCommandRuntime, error) {
	if executablePath := strings.TrimSpace(payload.Executable); executablePath != "" {
		args := append([]string(nil), payload.Args...)
		workingDirectory := strings.TrimSpace(payload.WorkingDirectory)
		if workingDirectory == "" {
			workingDirectory = resolveUserHomeDirectory()
		}
		shellKind := strings.TrimSpace(payload.ShellKind)
		if shellKind == "" {
			shellKind = strings.TrimPrefix(filepath.Base(executablePath), "-")
		}
		env := buildRuntimeEnv(os.Environ(), payload.UnsetEnv, payload.Env)
		args, env, preinstalled := withShellStartupIntegration(shellKind, args, env, false)
		return localCommandRuntime{
			shellKind:                    shellKind,
			shellIntegrationPreinstalled: preinstalled,
			executablePath:               executablePath,
			args:                         args,
			env:                          env,
			workingDirectory:             workingDirectory,
		}, nil
	}

	executablePath, err := resolveUnixShellExecutable()
	if err != nil {
		return localCommandRuntime{}, err
	}

	workingDirectory := resolveUserHomeDirectory()
	shellKind := strings.TrimPrefix(filepath.Base(executablePath), "-")
	// 맥의 터미널들은 셸을 로그인 셸로 띄운다. Homebrew 를 비롯해 PATH 를 ~/.zprofile 에 적게 하는 안내가 많아, 그러지 않으면 보통
	// 터미널에서 되던 명령이 여기서는 없다고 나온다. 리눅스의 터미널들은 그러지 않는다.
	login := runtime.GOOS == "darwin"
	args, env, preinstalled := withShellStartupIntegration(shellKind, nil, os.Environ(), login)
	return localCommandRuntime{
		shellKind:                    shellKind,
		shellIntegrationPreinstalled: preinstalled,
		// bash 는 로그인 셸이면 --init-file 을 보지 않는다. 그 파일이 로그인 셸의 설정까지 대신 읽는다(withBashStartupIntegration).
		login:            login && !slices.Contains(args, bashInitFileFlag),
		executablePath:   executablePath,
		args:             args,
		env:              env,
		workingDirectory: workingDirectory,
	}, nil
}

func resolveUnixShellExecutable() (string, error) {
	return resolveUnixShellExecutableWithLookup(os.Getenv("SHELL"), isUnixShellUsable)
}

func resolveUnixShellExecutableWithLookup(shellValue string, canUse func(string) bool) (string, error) {
	if candidate := strings.TrimSpace(shellValue); candidate != "" && canUse(candidate) {
		return candidate, nil
	}
	for _, candidate := range []string{"/bin/bash", "/bin/sh"} {
		if canUse(candidate) {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("could not resolve a usable local shell")
}

func isUnixShellUsable(candidate string) bool {
	if candidate == "" {
		return false
	}
	if strings.Contains(candidate, "/") {
		info, err := os.Stat(candidate)
		return err == nil && !info.IsDir()
	}
	_, err := exec.LookPath(candidate)
	return err == nil
}

func resolveUserHomeDirectory() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

func ensureUnixTerminalEnv(env []string) []string {
	nextEnv := append([]string(nil), env...)
	nextEnv = ensureEnvDefault(nextEnv, "TERM", "xterm-256color")
	return ensureUnixLocaleEnv(nextEnv, runtime.GOOS)
}

func ensureEnvDefault(env []string, key, fallbackValue string) []string {
	for index, entry := range env {
		entryKey, value, found := strings.Cut(entry, "=")
		if !found || entryKey != key {
			continue
		}
		if strings.TrimSpace(value) == "" {
			env[index] = key + "=" + fallbackValue
		}
		return env
	}
	return append(env, key+"="+fallbackValue)
}

func ensureUnixLocaleEnv(env []string, goos string) []string {
	if envHasNonEmptyValue(env, "LC_ALL") || envHasUTF8Locale(env) {
		return env
	}
	if lcCtype, found := envValue(env, "LC_CTYPE"); found && strings.TrimSpace(lcCtype) != "" {
		return env
	}

	fallbackValue := "C.UTF-8"
	if goos == "darwin" {
		fallbackValue = "UTF-8"
	}
	return ensureEnvDefault(env, "LC_CTYPE", fallbackValue)
}

func envValue(env []string, key string) (string, bool) {
	for _, entry := range env {
		entryKey, value, found := strings.Cut(entry, "=")
		if found && entryKey == key {
			return value, true
		}
	}
	return "", false
}

func envHasNonEmptyValue(env []string, key string) bool {
	value, found := envValue(env, key)
	return found && strings.TrimSpace(value) != ""
}

func envHasUTF8Locale(env []string) bool {
	for _, key := range []string{"LANG", "LC_CTYPE"} {
		value, found := envValue(env, key)
		if found && isUTF8LocaleValue(value) {
			return true
		}
	}
	return false
}

func isUTF8LocaleValue(value string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(value), "-", ""))
	return strings.Contains(normalized, "utf8")
}

func (r *unixPTYRunner) Write(data []byte) error {
	_, err := r.ptyFile.Write(data)
	return err
}

func (r *unixPTYRunner) Resize(cols, rows int) error {
	cols, rows = normalizedSize(cols, rows)
	return pty.Setsize(r.ptyFile, &pty.Winsize{
		Cols: uint16(cols),
		Rows: uint16(rows),
	})
}

func (r *unixPTYRunner) Kill() error {
	if r.command.Process == nil {
		return nil
	}
	return ignoreProcessDone(r.command.Process.Kill())
}

func (r *unixPTYRunner) Close() error {
	return r.ptyFile.Close()
}

func (r *unixPTYRunner) Streams() []io.Reader {
	return []io.Reader{r.ptyFile}
}

func (r *unixPTYRunner) Wait() (sessionExit, error) {
	err := r.command.Wait()
	if err == nil {
		return sessionExit{ExitCode: 0}, nil
	}

	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		exit := sessionExit{
			ExitCode: exitErr.ExitCode(),
		}
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			exit.Signal = status.Signal().String()
		}
		return exit, nil
	}

	return sessionExit{}, err
}

func (r *unixPTYRunner) ShellKind() string {
	return r.shellKind
}
