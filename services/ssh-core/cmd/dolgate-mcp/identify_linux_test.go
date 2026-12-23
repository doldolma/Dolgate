package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func init() {
	helpers["hold"] = holdConnection
	helpers["spawn"] = spawnHold
	helpers["orphan"] = orphanHold
	helpers["connect-then-exec"] = connectThenExec
	helpers["fake-dolgate"] = fakeDolgateServer
	helpers["start-bridge"] = startBridge
	helpers["stay"] = stayAlive
}

// stayAlive keeps the process running until it is killed.
func stayAlive() int {
	time.Sleep(time.Minute)
	return 0
}

// holdConnection connects to DOLGATE_MCP_SOCKET as a bridge does, prints its
// pid and keeps the connection until stdin ends.
func holdConnection() int {
	conn, err := net.Dial("unix", os.Getenv("DOLGATE_MCP_SOCKET"))
	if err != nil {
		return 3
	}
	defer conn.Close()
	fmt.Println(os.Getpid())
	_, _ = io.Copy(io.Discard, os.Stdin)
	return 0
}

// holdCommand runs the hold helper, as the user (and group) whose id is
// DOLGATE_MCP_HOLD_AS when that is set.
func holdCommand() *exec.Cmd {
	child := exec.Command(os.Getenv("DOLGATE_MCP_CHILD"), "-test.run=^$")
	child.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=hold")
	if id, err := strconv.ParseUint(os.Getenv("DOLGATE_MCP_HOLD_AS"), 10, 32); err == nil {
		child.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(id), Gid: uint32(id)}}
	}
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	return child
}

// spawnHold starts the bridge (the hold helper of DOLGATE_MCP_CHILD) and
// waits for it, so a test chooses the program that starts a bridge.
func spawnHold() int {
	if holdCommand().Run() != nil {
		return 4
	}
	return 0
}

// orphanHold starts the bridge and exits at once.
func orphanHold() int {
	if holdCommand().Start() != nil {
		return 4
	}
	return 0
}

// connectThenExec connects to DOLGATE_MCP_SOCKET, prints its pid and runs
// exec of cat, which keeps the connection until stdin ends: a program that
// is not the bridge.
func connectThenExec() int {
	fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil || unix.Connect(fd, &unix.SockaddrUnix{Name: os.Getenv("DOLGATE_MCP_SOCKET")}) != nil {
		return 3
	}
	cat, err := exec.LookPath("cat")
	if err != nil {
		return 4
	}
	fmt.Println(os.Getpid())
	_ = syscall.Exec(cat, []string{"cat"}, os.Environ())
	return 5
}

// startBridge starts the bridge for DOLGATE_MCP_SOCKET on its own stdin and
// stdout, prints the bridge's pid and waits to be killed: a client that
// starts a bridge.
func startBridge() int {
	self, err := os.Executable()
	if err != nil {
		return 3
	}
	args, _ := json.Marshal([]string{"--socket", os.Getenv("DOLGATE_MCP_SOCKET")})
	bridge := exec.Command(self, "-test.run=^$")
	bridge.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=", "DOLGATE_MCP_RUN="+string(args))
	bridge.Stdin, bridge.Stdout, bridge.Stderr = os.Stdin, os.Stdout, os.Stderr
	if bridge.Start() != nil {
		return 4
	}
	fmt.Println(bridge.Process.Pid)
	time.Sleep(time.Minute)
	return 0
}

// fakeDolgateServer listens on DOLGATE_MCP_SOCKET and answers every request
// with a ready status until stdin ends.
func fakeDolgateServer() int {
	listener, err := net.Listen("unix", os.Getenv("DOLGATE_MCP_SOCKET"))
	if err != nil {
		return 3
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				lines := bufio.NewReader(conn)
				for {
					if _, err := lines.ReadBytes('\n'); err != nil {
						return
					}
					_, _ = conn.Write([]byte(`{"version":1,"ready":true,"reason":null}` + "\n"))
				}
			}()
		}
	}()
	fmt.Println(os.Getpid())
	_, _ = io.Copy(io.Discard, os.Stdin)
	return 0
}

func testBinary(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err == nil {
		self, err = filepath.EvalSymlinks(self)
	}
	if err != nil {
		t.Fatal(err)
	}
	return self
}

func copyFile(t *testing.T, from, to string, mode os.FileMode) {
	t.Helper()
	data, err := os.ReadFile(from)
	if err == nil {
		err = os.MkdirAll(filepath.Dir(to), 0o755)
	}
	if err == nil {
		err = os.WriteFile(to, data, mode)
	}
	if err == nil {
		err = os.Chmod(to, mode)
	}
	if err != nil {
		t.Fatal(err)
	}
}

// tempDir is a short temporary folder for sockets, with symlinks resolved
// as /proc shows paths.
func tempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "dgm")
	if err == nil {
		dir, err = filepath.EvalSymlinks(dir)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// started is a program a test started that prints a pid when it is ready
// and exits when its stdin closes.
type started struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	pid   int // the pid it printed
}

func start(t *testing.T, env []string, command ...string) *started {
	t.Helper()
	return startAs(t, nil, env, command...)
}

// startAs is start for another user when cred is set.
func startAs(t *testing.T, cred *syscall.Credential, env []string, command ...string) *started {
	t.Helper()
	cmd := exec.Command(command[0], command[1:]...)
	cmd.Env = append(os.Environ(), env...)
	cmd.Stderr = os.Stderr
	if cred != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: cred}
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	s := &started{cmd: cmd, stdin: stdin}
	pinned := -1
	t.Cleanup(func() {
		stdin.Close()
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
		// The process that printed the pid may not be a child of the test.
		if pinned >= 0 {
			_ = unix.PidfdSendSignal(pinned, unix.SIGKILL, nil, 0)
			_ = unix.Close(pinned)
		}
	})
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if s.pid, err = strconv.Atoi(strings.TrimSpace(line)); err != nil {
		t.Fatalf("%v printed %q: %v", command, line, err)
	}
	if fd, err := unix.PidfdOpen(s.pid, 0); err == nil {
		pinned = fd
	}
	return s
}

// bridgeUnder starts a bridge (this test binary, connected to a socket of
// the test) under the program the command runs and returns the connection
// as Dolgate accepts it, with the bridge.
func bridgeUnder(t *testing.T, helper string, command ...string) (*os.File, *started) {
	t.Helper()
	return bridgeUnderAs(t, nil, helper, command...)
}

// bridgeUnderAs is bridgeUnder for a program of another user when cred is
// set.
func bridgeUnderAs(t *testing.T, cred *syscall.Credential, helper string, command ...string) (*os.File, *started) {
	t.Helper()
	dir := tempDir(t)
	sock := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if cred != nil && (os.Chmod(dir, 0o755) != nil || os.Chmod(sock, 0o777) != nil) {
		t.Fatal("cannot open the socket to other users")
	}
	bridge := startAs(t, cred, []string{"DOLGATE_MCP_HELPER=" + helper, "DOLGATE_MCP_CHILD=" + testBinary(t), "DOLGATE_MCP_SOCKET=" + sock}, command...)
	_ = listener.(*net.UnixListener).SetDeadline(time.Now().Add(30 * time.Second))
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	file, err := conn.(*net.UnixConn).File()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file, bridge
}

func parentOf(t *testing.T, pid int) int {
	t.Helper()
	st, err := readStat(pid)
	if err != nil {
		t.Fatal(err)
	}
	return st.ppid
}

func identifiedPeer(t *testing.T, fd *os.File) peer {
	t.Helper()
	code, output, reason := identifyRun(t, fd, "dev")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, reason)
	}
	var got peer
	if err := json.Unmarshal(output, &got); err != nil || got.Writable == nil {
		t.Fatalf("output %s", output)
	}
	if keys := jsonKeys(t, output); keys != "id,path,pid,ppid,productPath,team,writable" {
		t.Errorf("fields %s", keys)
	}
	if ppid := parentOf(t, got.PID); got.PPID != ppid {
		t.Errorf("ppid %d, but the bridge's parent is %d", got.PPID, ppid)
	}
	return got
}

func TestProcfsOfThisKernel(t *testing.T) {
	own, err := readStat(os.Getpid())
	if err != nil || own.ppid != os.Getppid() || own.start == 0 {
		t.Fatalf("own stat %+v %v", own, err)
	}
	procs := system()
	if exe, err := procs.exe(os.Getpid()); err != nil || exe != testBinary(t) {
		t.Errorf("own exe %q %v", exe, err)
	}
	var st unix.Stat_t
	if err := unix.Stat(testBinary(t), &st); err != nil {
		t.Fatal(err)
	}
	if info, err := exeInfo(os.Getpid()); err != nil || info != (fileInfo{uid: st.Uid, mode: st.Mode, gid: st.Gid}) || info.mode&unix.S_IFMT != unix.S_IFREG {
		t.Errorf("own exe info %+v %v", info, err)
	}

	// A child is this test itself, not sleep: where one binary holds sleep and
	// other tools (uutils on Ubuntu 26.04), a copy with another name exits at once.
	stay := func(binary string) *exec.Cmd {
		cmd := exec.Command(binary, "-test.run=^$")
		cmd.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=stay")
		return cmd
	}

	// The command name of a process may hold parentheses and spaces.
	odd := filepath.Join(tempDir(t), "a) S 1 (b")
	copyFile(t, testBinary(t), odd, 0o755)
	child := stay(odd)
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { child.Process.Kill(); child.Wait() }()
	if st, err := readStat(child.Process.Pid); err != nil || st.ppid != os.Getpid() || st.start < own.start {
		t.Errorf("child stat %+v %v, own %+v", st, err, own)
	}

	fd, err := openPidfd(child.Process.Pid)
	if errors.Is(err, errNoPidfd) {
		t.Skip("no pidfds before Linux 5.3")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer fd.close()
	if fd.exited() {
		t.Error("a running child exited")
	}
	_ = child.Process.Kill()
	_ = child.Wait()
	if !fd.exited() {
		t.Error("a killed child did not exit")
	}

	// The pidfd of a socket's peer. SO_PEERPIDFD (Linux 6.5) pins the
	// process that connected, whatever pid it is given; before, the pid is
	// all there is.
	other := stay(testBinary(t))
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { other.Process.Kill(); other.Wait() }()
	ours, _ := socketPair(t)
	peerFD, err := pinPeer(int(ours.Fd()), other.Process.Pid)
	if err != nil || peerFD.exited() {
		t.Fatalf("peer pidfd: %v", err)
	}
	defer peerFD.close()
	want := other.Process.Pid
	if fd, err := unix.GetsockoptInt(int(ours.Fd()), unix.SOL_SOCKET, unix.SO_PEERPIDFD); err == nil {
		unix.Close(fd)
		want = os.Getpid()
	} else {
		t.Logf("SO_PEERPIDFD: %v", err)
	}
	if pid := pidfdPID(t, peerFD.(processFD)); pid != want {
		t.Errorf("the peer pidfd pins pid %d, want %d", pid, want)
	}
}

// pidfdPID is the pid that a pidfd of this process pins, from its fdinfo.
func pidfdPID(t *testing.T, fd processFD) int {
	t.Helper()
	info, err := os.ReadFile(procFile(os.Getpid(), "fdinfo/"+strconv.Itoa(int(fd))))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(info), "\n") {
		if value, ok := strings.CutPrefix(line, "Pid:"); ok {
			if pid, err := strconv.Atoi(strings.TrimSpace(value)); err == nil {
				return pid
			}
		}
	}
	t.Fatalf("no pid in %q", info)
	return 0
}

// TestIdentify connects the child to this test process, which runs the same
// executable, as a bridge would be.
func TestIdentify(t *testing.T) {
	_, theirs := socketPair(t)
	if os.Getppid() <= 1 {
		if code, _, reason := identifyRun(t, theirs, "dev"); code != 1 || reason != "orphaned bridge" {
			t.Errorf("without a parent: exit %d %s", code, reason)
		}
		t.Skip("this test process has no parent to identify")
	}
	parent, err := os.Readlink(procFile(os.Getppid(), "exe"))
	if errors.Is(err, fs.ErrPermission) {
		// Another user, such as root, started the tests.
		if code, _, reason := identifyRun(t, theirs, "dev"); code != 1 || reason != "parent exe unreadable: permission denied" {
			t.Errorf("parent of another user: exit %d %s", code, reason)
		}
		t.Skip("the parent of this test process runs as another user")
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"dev", "packaged"} {
		code, output, reason := identifyRun(t, theirs, mode)
		if code != 0 {
			t.Fatalf("%s: exit %d %s", mode, code, reason)
		}
		var got peer
		if err := json.Unmarshal(output, &got); err != nil || got.Writable == nil {
			t.Fatalf("%s: %s", mode, output)
		}
		if keys := jsonKeys(t, output); keys != "id,path,pid,ppid,productPath,team,writable" {
			t.Errorf("fields %s", keys)
		}
		path := normalizeExe(parent)
		if got.Team != linuxTeam || got.Path != path || got.ID != approvalID(path) || got.ProductPath || got.PID != os.Getpid() ||
			got.PPID != os.Getppid() {
			t.Errorf("%s: %+v, want parent %s", mode, got, path)
		}
	}
}

// TestIdentifyWhenPidfdsAreMissing runs the check as older kernels allow it.
func TestIdentifyWhenPidfdsAreMissing(t *testing.T) {
	if _, err := os.Readlink(procFile(os.Getppid(), "exe")); os.Getppid() <= 1 || err != nil {
		t.Skip("this test process has no parent to identify")
	}
	ours, _ := socketPair(t)
	want, err := system().identify(int(ours.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	before65 := system()
	before65.pinPeer = func(_, pid int) (pidfd, error) { return openPidfd(pid) }
	before53 := system()
	before53.pinPeer = func(int, int) (pidfd, error) { return nil, errNoPidfd }
	before53.pin = func(int) (pidfd, error) { return nil, errNoPidfd }
	for name, procs := range map[string]procfs{"before Linux 6.5": before65, "before Linux 5.3": before53} {
		if got, err := procs.identify(int(ours.Fd())); err != nil || got.Path != want.Path || got.PID != want.PID {
			t.Errorf("%s: %+v %v", name, got, err)
		}
	}
}

func TestIdentifyParents(t *testing.T) {
	self := testBinary(t)
	t.Run("shell", func(t *testing.T) {
		shell, err := filepath.EvalSymlinks("/bin/sh")
		if err != nil {
			t.Skip("no /bin/sh")
		}
		fd, bridge := bridgeUnder(t, "hold", "/bin/sh", "-c", `"$DOLGATE_MCP_CHILD" -test.run='^$'; true`)
		if parentOf(t, bridge.pid) != bridge.cmd.Process.Pid {
			t.Fatal("the shell did not start the bridge")
		}
		got := identifiedPeer(t, fd)
		if got.Path != shell || got.ID != shell || got.PID != bridge.pid || *got.Writable {
			t.Errorf("%+v (writable %v), want %s", got, *got.Writable, shell)
		}
	})
	t.Run("copied program", func(t *testing.T) {
		dir := tempDir(t)
		tool := filepath.Join(dir, "tool")
		copyFile(t, self, tool, 0o755)
		fd, bridge := bridgeUnder(t, "spawn", tool, "-test.run=^$")
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != tool || got.PID != bridge.pid || *got.Writable {
			t.Errorf("%+v (writable %v), want %s", got, *got.Writable, tool)
		}
		// Others may write the program, then its folder.
		if err := os.Chmod(tool, 0o757); err != nil {
			t.Fatal(err)
		}
		if got := identifiedPeer(t, fd); !*got.Writable {
			t.Error("a program that others may write")
		}
		if err := os.Chmod(tool, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o777); err != nil {
			t.Fatal(err)
		}
		if got := identifiedPeer(t, fd); !*got.Writable {
			t.Error("a folder that others may write")
		}
		if err := os.Chmod(dir, os.ModeSticky|0o777); err != nil {
			t.Fatal(err)
		}
		if got := identifiedPeer(t, fd); *got.Writable {
			t.Error("a sticky folder")
		}
	})
	t.Run("program deleted while it runs", func(t *testing.T) {
		tool := filepath.Join(tempDir(t), "tool")
		copyFile(t, self, tool, 0o755)
		fd, _ := bridgeUnder(t, "spawn", tool, "-test.run=^$")
		if err := os.Remove(tool); err != nil {
			t.Fatal(err)
		}
		if raw, _ := os.Readlink(procFile(parentOfFD(t, fd), "exe")); raw != tool+" (deleted)" {
			t.Fatalf("the kernel shows %q", raw)
		}
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != tool {
			t.Errorf("%+v, want %s", got, tool)
		}
	})
	t.Run("package npm replaced while it runs", func(t *testing.T) {
		pkg := filepath.Join(tempDir(t), "lib", "node_modules", "@scope", "tool")
		tool := filepath.Join(pkg, "bin", "tool.exe")
		copyFile(t, self, tool, 0o755)
		fd, _ := bridgeUnder(t, "spawn", tool, "-test.run=^$")
		// What npm does: move the folder aside, then delete it.
		retired := filepath.Join(filepath.Dir(pkg), ".tool-"+pathSafeHash(pkg))
		if err := os.Rename(pkg, retired); err != nil {
			t.Fatal(err)
		}
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != tool {
			t.Errorf("moved aside: %+v, want %s", got, tool)
		}
		if err := os.RemoveAll(retired); err != nil {
			t.Fatal(err)
		}
		if raw, _ := os.Readlink(procFile(parentOfFD(t, fd), "exe")); raw != filepath.Join(retired, "bin", "tool.exe")+" (deleted)" {
			t.Fatalf("the kernel shows %q", raw)
		}
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != tool {
			t.Errorf("deleted: %+v, want %s", got, tool)
		}
	})
	t.Run("folder that looks moved aside", func(t *testing.T) {
		tool := filepath.Join(tempDir(t), "lib", "node_modules", "@scope", ".tool-1devilah", "bin", "tool.exe")
		copyFile(t, self, tool, 0o755)
		fd, _ := bridgeUnder(t, "spawn", tool, "-test.run=^$")
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != tool {
			t.Errorf("%+v, want %s", got, tool)
		}
	})
	t.Run("versions", func(t *testing.T) {
		versions := filepath.Join(tempDir(t), ".local", "share", "claude", "versions")
		tool := filepath.Join(versions, "9.9.9")
		copyFile(t, self, tool, 0o755)
		fd, _ := bridgeUnder(t, "spawn", tool, "-test.run=^$")
		if got := identifiedPeer(t, fd); got.Path != tool || got.ID != versions+"/*" {
			t.Errorf("%+v, want %s", got, versions+"/*")
		}
	})
}

// parentOfFD is the parent of the process that connected fd.
func parentOfFD(t *testing.T, fd *os.File) int {
	t.Helper()
	pid, _, err := peerCred(int(fd.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	return parentOf(t, pid)
}

func TestIdentifyRejects(t *testing.T) {
	t.Run("pipe", func(t *testing.T) {
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		defer w.Close()
		if code, _, reason := identifyRun(t, r, "dev"); code != 1 || reason != "no peer credentials" {
			t.Errorf("exit %d %q", code, reason)
		}
	})
	t.Run("not the bridge", func(t *testing.T) {
		fd, other := bridgeUnder(t, "connect-then-exec", testBinary(t), "-test.run=^$")
		cat, err := exec.LookPath("cat")
		if err == nil {
			cat, err = filepath.EvalSymlinks(cat)
		}
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, func() bool {
			exe, _ := os.Readlink(procFile(other.pid, "exe"))
			return exe == cat
		})
		if code, _, reason := identifyRun(t, fd, "dev"); code != 1 || reason != "not the bridge" {
			t.Errorf("exit %d %q", code, reason)
		}
	})
	t.Run("orphaned bridge", func(t *testing.T) {
		fd, bridge := bridgeUnder(t, "orphan", testBinary(t), "-test.run=^$")
		waitFor(t, func() bool { return parentOf(t, bridge.pid) != bridge.cmd.Process.Pid })
		if ppid := parentOf(t, bridge.pid); ppid > 1 {
			t.Skipf("the bridge went to pid %d, a subreaper", ppid)
		}
		if code, _, reason := identifyRun(t, fd, "dev"); code != 1 || reason != "orphaned bridge" {
			t.Errorf("exit %d %q", code, reason)
		}
	})
	t.Run("parent of another user", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("needs root to run as another user")
		}
		// A program of root starts the bridge as nobody. That is not this
		// test, which runs as PID 1 when it is a container's entry point.
		t.Setenv("DOLGATE_MCP_HOLD_AS", "65534")
		root := &syscall.Credential{Uid: 0, Gid: 0} // with the socket open to nobody
		fd, _ := bridgeUnderAs(t, root, "spawn", testBinary(t), "-test.run=^$")
		nobody := &syscall.Credential{Uid: 65534, Gid: 65534}
		cmd := childCommand(t, "--identify", "dev")
		cmd.ExtraFiles = []*os.File{fd}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: nobody}
		var stderr strings.Builder
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 || reasonLine(stderr.String()) != "parent exe unreadable: permission denied" {
			t.Errorf("%v %q", err, stderr.String())
		}
	})
	t.Run("another user", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("needs root to run as another user")
		}
		_, theirs := socketPair(t)
		cmd := childCommand(t, "--identify", "dev")
		cmd.ExtraFiles = []*os.File{theirs}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
		var stderr strings.Builder
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 || reasonLine(stderr.String()) != "peer uid mismatch" {
			t.Errorf("%v %q", err, stderr.String())
		}
	})
}

// TestReleaseBridgeVerifiesApp runs copies of this test binary as Dolgate
// and as its bridge, laid out as the packages install them.
func TestReleaseBridgeVerifiesApp(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action { return keep(`{"version":1}`) })
	releaseBuild = "true"
	r := newClient(f.path).request("get_status", json.RawMessage(`{}`))
	releaseBuild = ""
	if reasonOf(r) != "unverified_server" {
		t.Errorf("a server that is not the app: %s", r.raw)
	}

	self := testBinary(t)
	dir := tempDir(t)
	if os.Geteuid() == 0 && os.Chmod(dir, 0o755) != nil {
		t.Fatal("cannot let another user run the app")
	}
	bridge := filepath.Join(dir, "Dolgate", "resources", "bin", "dolgate-mcp")
	copyFile(t, self, bridge, 0o755)
	app := filepath.Join(dir, "Dolgate", "dolgate")
	copyFile(t, self, app, 0o755)
	other := filepath.Join(dir, "Other", "dolgate")
	copyFile(t, self, other, 0o755)
	// serve runs app as Dolgate, as another user when cred is set, and
	// returns its socket.
	serve := func(t *testing.T, cred *syscall.Credential, app string) string {
		t.Helper()
		sockets := tempDir(t)
		if cred != nil && os.Chmod(sockets, 0o777) != nil {
			t.Fatal("cannot let another user make the socket")
		}
		sock := filepath.Join(sockets, "s")
		startAs(t, cred, []string{"DOLGATE_MCP_HELPER=fake-dolgate", "DOLGATE_MCP_SOCKET=" + sock}, app, "-test.run=^$")
		return sock
	}
	// status asks the bridge for the status once meanwhile, when set, ran
	// while the bridge runs.
	status := func(t *testing.T, sock string, release bool, meanwhile func()) map[string]any {
		t.Helper()
		args, _ := json.Marshal([]string{"--socket", sock})
		cmd := exec.Command(bridge, "-test.run=^$")
		cmd.Env = append(os.Environ(), "DOLGATE_MCP_RUN="+string(args), "DOLGATE_MCP_RELEASE="+strconv.FormatBool(release))
		var output bytes.Buffer
		cmd.Stdout = &output
		stdin, err := cmd.StdinPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err != nil {
			t.Fatal(err)
		}
		if meanwhile != nil {
			meanwhile()
		}
		_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status"}}`+"\n")
		stdin.Close()
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
		messages := readLines(t, &output)
		if len(messages) != 1 {
			t.Fatalf("output %s", output.String())
		}
		value, _ := toolText(t, messages[0])
		return value
	}
	// update puts a new copy in place of a file, as a package update does.
	update := func(file string) {
		if err := os.Remove(file); err != nil {
			t.Error(err)
		}
		copyFile(t, self, file, 0o755)
	}

	if got := status(t, serve(t, nil, app), true, nil); got["ready"] != true {
		t.Errorf("the installed app: %v", got)
	}
	// An update replaces the app and the bridge while they run.
	sock := serve(t, nil, app)
	update(app)
	if raw, _ := os.Readlink(procFile(serverPID(t, sock), "exe")); raw != app+" (deleted)" {
		t.Fatalf("the kernel shows %q", raw)
	}
	if got := status(t, sock, true, nil); got["ready"] != true {
		t.Errorf("the app updated while it runs: %v", got)
	}
	if got := status(t, serve(t, nil, app), true, func() { update(bridge) }); got["ready"] != true {
		t.Errorf("the bridge updated while it runs: %v", got)
	}
	if got := status(t, serve(t, nil, other), true, nil); got["reason"] != "unverified_server" || got["nextStep"] != nextSteps["unverified_server"] {
		t.Errorf("another app: %v", got)
	}
	if got := status(t, serve(t, nil, other), false, nil); got["ready"] != true {
		t.Errorf("another app, dev bridge: %v", got)
	}
	t.Run("app of another user", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("needs root to run the app as another user")
		}
		sock := serve(t, &syscall.Credential{Uid: 65534, Gid: 65534}, app)
		for _, release := range []bool{true, false} {
			if got := status(t, sock, release, nil); got["reason"] != "unverified_server" {
				t.Errorf("release %v: %v", release, got)
			}
		}
	})
}

// serverPID is the pid of the process that listens on sock.
func serverPID(t *testing.T, sock string) int {
	t.Helper()
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	file, err := conn.(*net.UnixConn).File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	pid, _, err := peerCred(int(file.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	return pid
}

// TestBridgeOfAnExitedClient: the program that started a bridge exits, and
// the bridge goes to a subreaper, as it goes to systemd --user in a desktop
// session. Dolgate would take the subreaper for the program that started the
// bridge, so the bridge opens no connection any more.
func TestBridgeOfAnExitedClient(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action { return keep(`{"version":1,"ready":true}`) })
	// This test is the subreaper.
	if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0); err != nil {
		t.Skipf("no subreaper: %v", err)
	}
	defer unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0)
	in, toBridge, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	fromBridge, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer fromBridge.Close()
	client := exec.Command(testBinary(t), "-test.run=^$")
	client.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=start-bridge", "DOLGATE_MCP_SOCKET="+f.path)
	client.Stdin, client.Stdout, client.Stderr = in, out, os.Stderr
	err = client.Start()
	in.Close()
	out.Close()
	if err != nil {
		t.Fatal(err)
	}
	bridgePID := 0
	defer func() {
		// The bridge ends with its input. It is this test's child once the
		// client is gone.
		toBridge.Close()
		_ = client.Process.Kill()
		_ = client.Wait()
		if bridgePID > 0 {
			stop := time.AfterFunc(10*time.Second, func() { _ = unix.Kill(bridgePID, unix.SIGKILL) })
			defer stop.Stop()
			_, _ = unix.Wait4(bridgePID, nil, 0, nil)
		}
	}()
	_ = fromBridge.SetReadDeadline(time.Now().Add(30 * time.Second))
	lines := bufio.NewReader(fromBridge)
	line, err := lines.ReadString('\n')
	if bridgePID, err = strconv.Atoi(strings.TrimSpace(line)); err != nil {
		t.Fatalf("the client printed %q: %v", line, err)
	}
	ask := func(request string) map[string]any {
		t.Helper()
		if _, err := io.WriteString(toBridge, request+"\n"); err != nil {
			t.Fatal(err)
		}
		line, err := lines.ReadString('\n')
		var message map[string]any
		if err != nil || json.Unmarshal([]byte(line), &message) != nil {
			t.Fatalf("the bridge answered %q: %v", line, err)
		}
		return message
	}
	// Once it answers, the bridge noted the program that started it.
	ask(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
	_ = client.Process.Kill()
	_ = client.Wait()
	waitFor(t, func() bool { return parentOf(t, bridgePID) == os.Getpid() })
	value, _ := toolText(t, ask(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_status"}}`))
	if value["reason"] != "unverified_client" {
		t.Errorf("status %v", value)
	}
	if n := f.connections.Load(); n != 0 {
		t.Errorf("%d connections, want none", n)
	}
}

// TestClientExitsAfterBridgeConnected: the program that started a bridge
// exits after the bridge connected and before Dolgate identified the
// connection. The bridge goes to a subreaper, as to systemd --user in a
// desktop session, and --identify then finds that one. The request still
// names the program that started the bridge, so Dolgate sees that the two
// differ and refuses the request instead of taking it for the subreaper's.
func TestClientExitsAfterBridgeConnected(t *testing.T) {
	// This test is the subreaper.
	if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0); err != nil {
		t.Skipf("no subreaper: %v", err)
	}
	defer unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0)
	// --identify reads this process as the bridge's parent below. A test that
	// ran a program as another user left this process not dumpable (os/exec
	// starts it with vfork, and the child changed its credentials while it
	// shared this process's memory), and then only CAP_SYS_PTRACE, which
	// root in a container lacks, may read its executable.
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 1, 0, 0, 0); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(tempDir(t), "s")
	listener, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	in, toBridge, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	fromBridge, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer fromBridge.Close()
	client := exec.Command(testBinary(t), "-test.run=^$")
	client.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=start-bridge", "DOLGATE_MCP_SOCKET="+sock)
	client.Stdin, client.Stdout, client.Stderr = in, out, os.Stderr
	err = client.Start()
	in.Close()
	out.Close()
	if err != nil {
		t.Fatal(err)
	}
	bridgePID := 0
	defer func() {
		toBridge.Close()
		_ = client.Process.Kill()
		_ = client.Wait()
		if bridgePID > 0 {
			stop := time.AfterFunc(10*time.Second, func() { _ = unix.Kill(bridgePID, unix.SIGKILL) })
			defer stop.Stop()
			_, _ = unix.Wait4(bridgePID, nil, 0, nil)
		}
	}()
	_ = fromBridge.SetReadDeadline(time.Now().Add(30 * time.Second))
	line, err := bufio.NewReader(fromBridge).ReadString('\n')
	if bridgePID, err = strconv.Atoi(strings.TrimSpace(line)); err != nil {
		t.Fatalf("the client printed %q: %v", line, err)
	}
	if _, err := io.WriteString(toBridge, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status"}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	_ = listener.(*net.UnixListener).SetDeadline(time.Now().Add(30 * time.Second))
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	// Closing it lets the bridge, still waiting for the reply, finish.
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	sent, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var request struct {
		PPID int `json:"ppid"`
	}
	if err := json.Unmarshal(sent, &request); err != nil || request.PPID != client.Process.Pid {
		t.Fatalf("the request names parent %d, want the client %d: %s", request.PPID, client.Process.Pid, sent)
	}
	file, err := conn.(*net.UnixConn).File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	// While the client runs, --identify finds it, as the request says.
	if got := identifiedPeer(t, file); got.PPID != request.PPID {
		t.Errorf("identified parent %d while the client %d runs", got.PPID, request.PPID)
	}
	_ = client.Process.Kill()
	_ = client.Wait()
	waitFor(t, func() bool { return parentOf(t, bridgePID) == os.Getpid() })
	if got := identifiedPeer(t, file); got.PPID != os.Getpid() || got.PPID == request.PPID {
		t.Errorf("after the client exited: identified parent %d, request %d, subreaper %d", got.PPID, request.PPID, os.Getpid())
	}
}
