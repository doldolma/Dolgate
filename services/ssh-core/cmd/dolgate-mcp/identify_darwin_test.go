//go:build cgo

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func init() {
	helpers["fork-then-exec"] = forkThenExec
	helpers["start-bridge-of"] = startBridgeOf
}

func TestProcessHelpers(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	self, _ = filepath.EvalSymlinks(self)
	if path, ok := pidPath(os.Getpid()); !ok || path != self {
		t.Errorf("own path %q, want %q", path, self)
	}
	own, ok := processInfo(os.Getpid())
	if !ok || own.pid != os.Getpid() || own.ppid != os.Getppid() || own.uniqueID == 0 || own.version == 0 {
		t.Errorf("own info %+v", own)
	}
	if _, ok := signerOf(nil, os.Getpid()); ok {
		t.Error("the test binary is not signed by a team")
	}
	for _, pid := range []int{-1, 1 << 30} {
		if _, ok := pidPath(pid); ok {
			t.Errorf("path of pid %d", pid)
		}
		if _, ok := processInfo(pid); ok {
			t.Errorf("info of pid %d", pid)
		}
		if _, ok := signerOf(nil, pid); ok {
			t.Errorf("signer of pid %d", pid)
		}
	}
	if size := unsafe.Sizeof(uniqueIdentifiers{}); size != 56 {
		t.Errorf("struct proc_uniqidentifierinfo is 56 bytes, not %d", size)
	}

	// The audit token's pid version is the version processInfo reads.
	ours, _ := socketPair(t)
	if token, ok := peerToken(int(ours.Fd())); !ok || tokenPID(token) != os.Getpid() || tokenVersion(token) != own.version {
		t.Errorf("token pid %d version %d, want %d %d", tokenPID(token), tokenVersion(token), os.Getpid(), own.version)
	}

	// A child records who forked it.
	child := exec.Command("/bin/sleep", "30")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { child.Process.Kill(); child.Wait() }()
	info, ok := processInfo(child.Process.Pid)
	if !ok || info.ppid != os.Getpid() || info.parentUniqueID != own.uniqueID {
		t.Errorf("child %+v, own %+v", info, own)
	}
	procs, ok := system()
	if !ok {
		t.Fatal("no process table")
	}
	if procs.forkVersions && info.forkVersion != own.version {
		t.Errorf("child forked at version %d, own version %d", info.forkVersion, own.version)
	}
	if !procs.forkVersions && info.forkVersion != 0 {
		t.Errorf("fork version %d without kernel support", info.forkVersion)
	}
	t.Logf("kernel records fork versions: %v", procs.forkVersions)
}

// TestIdentify connects the child to this test process, which runs the same
// executable, as a bridge would be.
func TestIdentify(t *testing.T) {
	_, theirs := socketPair(t)
	if code, _ := identifyWith(t, theirs, "packaged"); code != 1 {
		t.Errorf("packaged mode accepted an unsigned bridge: exit %d", code)
	}
	code, output := identifyWith(t, theirs, "dev")
	parent, signed := signerOf(nil, os.Getppid())
	var got peer
	if code != 0 || json.Unmarshal(output, &got) != nil {
		t.Fatalf("exit %d %s", code, output)
	}
	path, _ := pidPath(os.Getppid())
	if !signed {
		// `go test` from an unsigned toolchain: the parent is named by its path.
		if keys := jsonKeys(t, output); keys != "id,path,pid,productPath,team,writable" {
			t.Errorf("fields %s", keys)
		}
		if got.Team != unsignedTeam || got.ID != unsignedID(path) || got.Path != path || got.ProductPath ||
			got.PID != os.Getpid() || got.Writable == nil || *got.Writable != othersCanChange(path) {
			t.Errorf("unsigned parent %+v", got)
		}
		return
	}
	// Dolgate reads these fields and no others on macOS.
	if keys := jsonKeys(t, output); keys != "id,path,pid,productPath,team" {
		t.Errorf("fields %s", keys)
	}
	want := peer{Team: parent.team, ID: parent.id, Path: path, ProductPath: isProductPath(parent.id, path), PID: os.Getpid()}
	if got != want {
		t.Errorf("peer %+v, want %+v", got, want)
	}
}

func TestIdentifyRejectsOtherPrograms(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	if code, _ := identifyWith(t, r, "dev"); code != 1 {
		t.Errorf("descriptor 3 is a pipe: exit %d", code)
	}

	if _, err := os.Stat("/usr/bin/nc"); err != nil {
		t.Skip("no /usr/bin/nc")
	}
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	listener, err := net.Listen("unix", filepath.Join(dir, "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	nc := exec.Command("/usr/bin/nc", "-U", filepath.Join(dir, "s"))
	stdin, _ := nc.StdinPipe()
	if err := nc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); nc.Process.Kill(); nc.Wait() }()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	file, err := conn.(*net.UnixConn).File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if code, output := identifyWith(t, file, "dev"); code != 1 {
		t.Errorf("peer is not the bridge executable: exit %d %s", code, output)
	}
}

// forkThenExec starts a child, prints its pid and then runs exec of the
// program in DOLGATE_MCP_EXEC, so the child's parent turns into that program
// without having forked it.
func forkThenExec() int {
	child := exec.Command("/bin/sleep", "60")
	if child.Start() != nil {
		return 3
	}
	fmt.Println(child.Process.Pid)
	target := os.Getenv("DOLGATE_MCP_EXEC")
	_ = syscall.Exec(target, []string{filepath.Base(target)}, os.Environ())
	return 4
}

// TestParentExecIsRejected poses as a signed program the way a script can
// pose as Claude: fork, then exec of the signed program. gofmt from the Go
// toolchain stands in for it, as it is signed by a team and waits for stdin.
func TestParentExecIsRejected(t *testing.T) {
	root, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Skip("no go command")
	}
	gofmt := filepath.Join(strings.TrimSpace(string(root)), "bin", "gofmt")
	if gofmt, err = filepath.EvalSymlinks(gofmt); err != nil {
		t.Skip("no gofmt")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	helper := exec.Command(self, "-test.run=^$")
	helper.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=fork-then-exec", "DOLGATE_MCP_EXEC="+gofmt)
	stdin, _ := helper.StdinPipe()
	stdout, _ := helper.StdoutPipe()
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); helper.Process.Kill(); helper.Wait() }()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	pid, convErr := strconv.Atoi(strings.TrimSpace(line))
	if err != nil || convErr != nil {
		t.Fatalf("helper printed %q: %v", line, err)
	}
	defer syscall.Kill(pid, syscall.SIGKILL)
	waitFor(t, func() bool {
		path, _ := pidPath(helper.Process.Pid)
		return path == gofmt
	})
	who, signed := signerOf(nil, helper.Process.Pid)
	if !signed {
		t.Skip("gofmt is not signed by a team")
	}
	child, ok := processInfo(pid)
	if !ok || child.ppid != helper.Process.Pid {
		t.Fatalf("child %+v of %d", child, helper.Process.Pid)
	}
	procs, ok := system()
	if !ok {
		t.Fatal("no process table")
	}
	// Everything else about the pose holds: only the fork version gives it away.
	unbound := procs
	unbound.forkVersions = false
	if got, err := unbound.describe(pid, child.version); err != nil || got.Team != who.team || got.ID != who.id {
		t.Fatalf("without fork versions: %+v %v", got, err)
	}
	if !procs.forkVersions {
		t.Skip("this kernel does not record fork versions (before macOS 15.4)")
	}
	if got, err := procs.describe(pid, child.version); err == nil {
		t.Errorf("a parent that ran exec after forking passed as %+v", *got)
	}
}

// TestDisclaimerFromAnotherProgram is the check of plan A13 where Claude
// Desktop is installed: its disclaimer helper started by any other program
// is told apart from the one Claude starts. Without Claude Desktop it skips.
func TestDisclaimerFromAnotherProgram(t *testing.T) {
	const disclaimer = "/Applications/Claude.app/Contents/Helpers/disclaimer"
	if _, err := os.Stat(disclaimer); err != nil {
		t.Skip("Claude Desktop is not installed")
	}
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	args, _ := json.Marshal([]string{"--socket", socket})
	bridge := exec.Command(disclaimer, "--pgroup", "--", self, "-test.run=^$")
	bridge.Env = append(os.Environ(), "DOLGATE_MCP_RUN="+string(args))
	bridge.Stdin = strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status"}}` + "\n")
	if err := bridge.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { bridge.Process.Kill(); bridge.Wait() }()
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
	defer file.Close()
	code, output := identifyWith(t, file, "dev")
	if _, err := bufio.NewReader(conn).ReadBytes('\n'); err == nil {
		_, _ = conn.Write([]byte(`{"version":1,"ready":true}` + "\n"))
	}
	var got peer
	if code != 0 || json.Unmarshal(output, &got) != nil {
		t.Fatalf("exit %d %s", code, output)
	}
	if got.Team != claudeTeam || got.ID != claudeHelper || got.Path != disclaimer || got.ProductPath {
		t.Errorf("disclaimer started by the test: %+v", got)
	}
}

// TestUnsignedProgramIsNamedByPath starts bridges from this test binary,
// which the Go linker signs ad hoc, with no team: a bridge is told apart by
// the path of the program that started it, as on Linux, and a program others
// may replace comes with a warning.
func TestUnsignedProgramIsNamedByPath(t *testing.T) {
	if who, signed := signerOf(nil, os.Getpid()); signed {
		t.Skipf("this test binary is signed by %s", who.team)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path, _ := pidPath(os.Getpid())
	got := bridgeFrom(t, self)
	if got.Team != unsignedTeam || got.ID != unsignedID(path) || got.Path != path || got.ProductPath ||
		got.Writable == nil || *got.Writable != othersCanChange(path) {
		t.Errorf("started by the test binary: %+v", got)
	}

	// A copy of it in a folder everyone may write to.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	shared := filepath.Join(root, "shared")
	if err := os.Mkdir(shared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0o777); err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	starter := filepath.Join(shared, "agent")
	if err := os.WriteFile(starter, program, 0o755); err != nil {
		t.Fatal(err)
	}
	got = bridgeFrom(t, starter)
	if got.Team != unsignedTeam || got.ID != starter || got.Path != starter || got.Writable == nil || !*got.Writable {
		t.Errorf("started by a program anyone may replace: %+v", got)
	}
}

// startBridgeOf starts the program in DOLGATE_MCP_BRIDGE as a bridge on
// DOLGATE_MCP_SOCKET, so this program is the bridge's parent, and waits for
// it.
func startBridgeOf() int {
	args, _ := json.Marshal([]string{"--socket", os.Getenv("DOLGATE_MCP_SOCKET")})
	bridge := exec.Command(os.Getenv("DOLGATE_MCP_BRIDGE"), "-test.run=^$")
	bridge.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=", "DOLGATE_MCP_RUN="+string(args))
	bridge.Stdin = os.Stdin
	if bridge.Start() != nil {
		return 4
	}
	_ = bridge.Wait()
	return 0
}

// bridgeFrom runs starter, a copy of this test binary or the binary itself,
// which starts this test binary as a bridge, and returns what --identify
// reports about the bridge.
func bridgeFrom(t *testing.T, starter string) peer {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	cmd := exec.Command(starter, "-test.run=^$")
	cmd.Env = append(os.Environ(), "DOLGATE_MCP_HELPER=start-bridge-of", "DOLGATE_MCP_BRIDGE="+self, "DOLGATE_MCP_SOCKET="+socket)
	cmd.Stdin = strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status"}}` + "\n")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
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
	defer file.Close()
	code, output := identifyWith(t, file, "dev")
	if _, err := bufio.NewReader(conn).ReadBytes('\n'); err == nil {
		_, _ = conn.Write([]byte(`{"version":1,"ready":true}` + "\n"))
	}
	var got peer
	if code != 0 || json.Unmarshal(output, &got) != nil {
		t.Fatalf("exit %d %s", code, output)
	}
	return got
}

// TestOthersCanChange checks who else may change an unsigned program: the
// file, its folder and the folder its versions sit in. A group that may write
// counts, as every user of a Mac is in staff.
func TestOthersCanChange(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		file, folder, versions os.FileMode
		writable               bool
	}{
		{name: "only this user", file: 0o755, folder: 0o755, versions: 0o755},
		{name: "the group may write the file", file: 0o775, folder: 0o755, versions: 0o755, writable: true},
		{name: "everyone may write the file", file: 0o757, folder: 0o755, versions: 0o755, writable: true},
		{name: "everyone may write its folder", file: 0o755, folder: 0o777, versions: 0o755, writable: true},
		{name: "a sticky folder", file: 0o755, folder: 0o1777, versions: 0o755},
		{name: "everyone may add a version", file: 0o755, folder: 0o755, versions: 0o777, writable: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The real path: t.TempDir is under /var, a link to /private/var.
			root, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			versions := filepath.Join(root, "Cellar", "agent")
			bin := filepath.Join(versions, "1.2.3", "bin")
			exe := filepath.Join(bin, "agent")
			if err := os.MkdirAll(bin, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(exe, nil, 0o755); err != nil {
				t.Fatal(err)
			}
			for name, mode := range map[string]os.FileMode{exe: tc.file, bin: tc.folder, versions: tc.versions} {
				if err := os.Chmod(name, mode|modeBits(mode)); err != nil {
					t.Fatal(err)
				}
			}
			if got := othersCanChange(exe); got != tc.writable {
				t.Errorf("writable %v", got)
			}
		})
	}
}

// modeBits turns the sticky bit of a numeric mode into Go's.
func modeBits(mode os.FileMode) os.FileMode {
	if mode&0o1000 != 0 {
		return os.ModeSticky
	}
	return 0
}

// TestDescribeRunningBridge checks a bridge process that a real client
// started, for example one of Claude Desktop's:
//
//	DOLGATE_MCP_BRIDGE_PID=<pid> DOLGATE_MCP_BRIDGE_PRODUCT=true go test -run TestDescribeRunningBridge -v ./cmd/dolgate-mcp
func TestDescribeRunningBridge(t *testing.T) {
	pid, err := strconv.Atoi(os.Getenv("DOLGATE_MCP_BRIDGE_PID"))
	if err != nil {
		t.Skip("set DOLGATE_MCP_BRIDGE_PID")
	}
	procs, ok := system()
	bridge, found := processInfo(pid)
	if !ok || !found {
		t.Fatalf("pid %d not found", pid)
	}
	got, err := procs.describe(pid, bridge.version)
	if err != nil {
		t.Fatalf("pid %d: %v", pid, err)
	}
	t.Logf("pid %d: %+v (fork versions: %v)", pid, *got, procs.forkVersions)
	if want := os.Getenv("DOLGATE_MCP_BRIDGE_PRODUCT"); want != "" && strconv.FormatBool(got.ProductPath) != want {
		t.Errorf("productPath %v, want %s", got.ProductPath, want)
	}
}
