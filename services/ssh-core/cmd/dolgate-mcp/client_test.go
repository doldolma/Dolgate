//go:build linux || (darwin && cgo)

package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// action is what the fake Dolgate does with one request line.
type action struct {
	reply string // written as is
	close bool   // close the connection after writing reply
	hang  bool   // write nothing and keep the connection open
}

// fakeDolgate accepts connections on a unix socket and answers each request
// line with whatever respond returns for it. conn and req count from 1.
type fakeDolgate struct {
	path     string
	listener net.Listener
	respond  func(conn, req int, line []byte) action

	connections atomic.Int32
	mu          sync.Mutex
	lines       []map[string]any
	open        []net.Conn
}

func startFake(t *testing.T, respond func(conn, req int, line []byte) action) *fakeDolgate {
	t.Helper()
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeDolgate{path: filepath.Join(dir, "d.sock"), respond: respond}
	f.listener, err = net.Listen("unix", f.path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		f.listener.Close()
		f.mu.Lock()
		for _, conn := range f.open {
			conn.Close()
		}
		f.mu.Unlock()
		os.RemoveAll(dir)
	})
	go func() {
		for {
			conn, err := f.listener.Accept()
			if err != nil {
				return
			}
			f.mu.Lock()
			f.open = append(f.open, conn)
			f.mu.Unlock()
			go f.serve(int(f.connections.Add(1)), conn)
		}
	}()
	return f
}

func (f *fakeDolgate) serve(index int, conn net.Conn) {
	lines := bufio.NewReader(conn)
	for req := 1; ; req++ {
		line, err := lines.ReadBytes('\n')
		if err != nil {
			conn.Close()
			return
		}
		var decoded map[string]any
		_ = json.Unmarshal(line, &decoded)
		f.mu.Lock()
		f.lines = append(f.lines, decoded)
		f.mu.Unlock()
		do := f.respond(index, req, line)
		if do.hang {
			continue
		}
		_, _ = conn.Write([]byte(do.reply))
		if do.close {
			conn.Close()
			return
		}
	}
}

func (f *fakeDolgate) requests() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]any{}, f.lines...)
}

func keep(reply string) action { return action{reply: reply + "\n"} }

func reasonOf(r reply) string { return stringField(r.fields, "reason") }

func TestKeepAliveReuse(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		return keep(`{"version":1,"state":"succeeded","n":` + string(encodeValue(req)) + `}`)
	})
	c := newClient(f.path)
	for i := 1; i <= 3; i++ {
		r := c.request("run_command", json.RawMessage(`{"hostId":"h","command":"echo <x>"}`))
		if stringField(r.fields, "state") != "succeeded" || string(r.fields["n"]) != string(encodeValue(i)) {
			t.Fatalf("call %d: %s", i, r.raw)
		}
	}
	if n := f.connections.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
	for _, line := range f.requests() {
		want := map[string]any{"keepAlive": true, "owner": c.owner, "minVersion": 1.0, "maxVersion": 1.0, "version": 1.0, "name": "run_command", "arguments": map[string]any{"hostId": "h", "command": "echo <x>"}}
		if runtime.GOOS == "linux" {
			want["ppid"] = float64(os.Getppid())
		}
		if len(line) != len(want) {
			t.Errorf("request %v", line)
		}
		for key, value := range want {
			if encoded, expected := mustJSON(line[key]), mustJSON(value); encoded != expected {
				t.Errorf("request %s = %s, want %s", key, encoded, expected)
			}
		}
	}
}

func mustJSON(v any) string {
	encoded, _ := json.Marshal(v)
	return string(encoded)
}

func TestReplyWithoutNewlineClosesConnection(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		return action{reply: `{"version":1,"ready":false,"reason":"unverified_client"}`, close: true}
	})
	c := newClient(f.path)
	for range 2 {
		if r := c.request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "unverified_client" {
			t.Fatalf("reply %s", r.raw)
		}
	}
	if n := f.connections.Load(); n != 2 {
		t.Errorf("%d connections, want 2", n)
	}
}

// TestIdleConnectionClosedByDolgate checks that the liveness check, not the
// retry, drops an idle connection that Dolgate has closed.
func TestIdleConnectionClosedByDolgate(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		return action{reply: `{"version":1,"ready":true}` + "\n", close: true}
	})
	c := newClient(f.path)
	var dead atomic.Int32
	c.alive = func(conn net.Conn) bool {
		alive := connAlive(conn)
		if !alive {
			dead.Add(1)
		}
		return alive
	}
	for i := range 3 {
		if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
			t.Fatalf("call %d: %s", i, r.raw)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if n := f.connections.Load(); n != 3 {
		t.Errorf("%d connections, want 3", n)
	}
	if n := dead.Load(); n != 2 {
		t.Errorf("the liveness check found %d closed connections, want 2", n)
	}
}

func TestRetryWhenReusedConnectionClosesBeforeReply(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if conn == 1 && req == 2 {
			return action{close: true}
		}
		return keep(`{"version":1,"conn":` + string(encodeValue(conn)) + `}`)
	})
	c := newClient(f.path)
	c.request("get_status", json.RawMessage(`{}`))
	r := c.request("run_command", json.RawMessage(`{"requestId":"r"}`))
	if string(r.fields["conn"]) != "2" {
		t.Fatalf("reply %s", r.raw)
	}
	if lines := f.requests(); len(lines) != 3 || mustJSON(lines[1]) != mustJSON(lines[2]) {
		t.Errorf("requests %v", lines)
	}
}

func TestRetryAfterWriteError(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if conn == 1 {
			return action{reply: `{"version":1,"conn":1}` + "\n", close: true}
		}
		return keep(`{"version":1,"conn":` + string(encodeValue(conn)) + `}`)
	})
	c := newClient(f.path)
	c.alive = func(net.Conn) bool { return true } // as if the close came right after the check
	c.request("get_status", json.RawMessage(`{}`))
	time.Sleep(50 * time.Millisecond)
	if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["conn"]) != "2" {
		t.Fatalf("reply %s", r.raw)
	}
}

func TestRetryOnlyOnce(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if conn == 1 && req == 1 {
			return keep(`{"version":1}`)
		}
		return action{close: true}
	})
	c := newClient(f.path)
	c.request("get_status", json.RawMessage(`{}`))
	if r := c.request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Fatalf("reply %s", r.raw)
	}
	if n := f.connections.Load(); n != 2 {
		t.Errorf("%d connections, want 2", n)
	}
}

func TestNoRetryOnFreshConnection(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action { return action{close: true} })
	if r := newClient(f.path).request("run_command", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Fatalf("reply %s", r.raw)
	}
	if n := f.connections.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
}

func TestNoRetryAfterPartialReply(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if req == 1 {
			return keep(`{"version":1}`)
		}
		return action{reply: `{"version":`, close: true}
	})
	c := newClient(f.path)
	c.request("get_status", json.RawMessage(`{}`))
	if r := c.request("run_command", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Fatalf("reply %s", r.raw)
	}
	if n := f.connections.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
}

func TestNoRetryAfterTimeout(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if req == 1 {
			return keep(`{"version":1}`)
		}
		return action{hang: true}
	})
	c := newClient(f.path)
	c.timeout = 300 * time.Millisecond
	c.request("get_status", json.RawMessage(`{}`))
	started := time.Now()
	if r := c.request("run_command", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Fatalf("reply %s", r.raw)
	}
	if elapsed := time.Since(started); elapsed < 300*time.Millisecond {
		t.Errorf("gave up after %v", elapsed)
	}
	if n := f.connections.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
}

func TestReplySizeLimit(t *testing.T) {
	large := `{"version":1,"stdout":"` + strings.Repeat("a", 7<<20) + `"}`
	f := startFake(t, func(conn, req int, line []byte) action {
		if strings.Contains(string(line), "large") {
			return keep(large)
		}
		return action{reply: `{"version":1,"stdout":"` + strings.Repeat("a", 9<<20), hang: false}
	})
	c := newClient(f.path)
	if r := c.request("run_command", json.RawMessage(`{"command":"large"}`)); string(r.raw) != large {
		t.Fatalf("7 MiB reply: %d bytes, reason %s", len(r.raw), reasonOf(r))
	}
	c.timeout = 5 * time.Second
	started := time.Now()
	if r := c.request("run_command", json.RawMessage(`{"command":"huge"}`)); reasonOf(r) != "app_unreachable" {
		t.Fatalf("9 MiB reply: %s", reasonOf(r))
	}
	if elapsed := time.Since(started); elapsed > 4*time.Second {
		t.Errorf("waited %v instead of stopping at 8 MiB", elapsed)
	}
}

func TestProtocolMismatch(t *testing.T) {
	for raw, reason := range map[string]string{
		`{"version":2}`:          "protocol_mismatch",
		`{"version":"1"}`:        "protocol_mismatch",
		`{"ready":true}`:         "protocol_mismatch",
		`{"version":1.0}`:        "",
		`[{"version":1}]`:        "app_unreachable",
		`null`:                   "app_unreachable",
		`"version"`:              "app_unreachable",
		`{"version":1} trailing`: "app_unreachable",
	} {
		f := startFake(t, func(conn, req int, line []byte) action { return keep(raw) })
		if r := newClient(f.path).request("get_status", json.RawMessage(`{}`)); reasonOf(r) != reason {
			t.Errorf("%s: reason %q, want %q (%s)", raw, reasonOf(r), reason, r.raw)
		}
	}
}

func TestUnreachableAndInvalidPath(t *testing.T) {
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if r := newClient(filepath.Join(dir, "none.sock")).request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Errorf("missing socket: %s", r.raw)
	}
	long := "/" + strings.Repeat("a", maxSocketPath-1)
	if r := newClient(long).request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "invalid_path" {
		t.Errorf("%d bytes: %s", len(long), r.raw)
	}
	if r := newClient(long[:len(long)-1]).request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Errorf("%d bytes: %s", len(long)-1, r.raw)
	}
}

// TestOrphanedBridgeOpensNoConnection: once the program that started the
// bridge exited, the bridge keeps the connection that Dolgate identified while
// that program ran, and opens no other.
func TestOrphanedBridgeOpensNoConnection(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action { return keep(`{"version":1,"ready":true}`) })
	c := newClient(f.path)
	if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
		t.Fatalf("reply %s", r.raw)
	}
	c.orphaned = func() bool { return true }
	if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
		t.Errorf("on the idle connection: %s", r.raw)
	}
	other := newClient(f.path)
	other.orphaned = func() bool { return true }
	if r := other.request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "unverified_client" {
		t.Errorf("on a new connection: %s", r.raw)
	}
	if n := f.connections.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
}

// TestRequestNamesTheParent: on Linux every request names the program that
// started the bridge, so Dolgate can refuse one whose bridge it identified
// after that program exited. Requests elsewhere stay as they were.
func TestRequestNamesTheParent(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action { return keep(`{"version":1,"ready":true}`) })
	c := newClient(f.path)
	for range 2 {
		if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
			t.Fatalf("reply %s", r.raw)
		}
	}
	lines := f.requests()
	if len(lines) != 2 {
		t.Fatalf("%d requests", len(lines))
	}
	for _, line := range lines {
		keys := make([]string, 0, len(line))
		for key := range line {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		want := "arguments,keepAlive,maxVersion,minVersion,name,owner,version"
		if runtime.GOOS == "linux" {
			want = "arguments,keepAlive,maxVersion,minVersion,name,owner,ppid,version"
			if line["ppid"] != float64(os.Getppid()) {
				t.Errorf("ppid %v, want %d", line["ppid"], os.Getppid())
			}
		}
		if got := strings.Join(keys, ","); got != want {
			t.Errorf("fields %s, want %s", got, want)
		}
	}
}

func TestReleaseBridgeRequiresSignature(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("signatures are checked on macOS only")
	}
	f := startFake(t, func(conn, req int, line []byte) action { return keep(`{"version":1}`) })
	releaseBuild = "true"
	defer func() { releaseBuild = "" }()
	if r := newClient(f.path).request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "unverified_server" {
		t.Errorf("unsigned release bridge: %s", r.raw)
	}
}

func TestConcurrentCallsUseOwnConnections(t *testing.T) {
	release := make(chan struct{})
	f := startFake(t, func(conn, req int, line []byte) action {
		if strings.Contains(string(line), "slow") {
			<-release
		}
		return keep(`{"version":1,"state":"succeeded"}`)
	})
	c := newClient(f.path)
	slow := make(chan reply)
	go func() { slow <- c.request("run_command", json.RawMessage(`{"command":"slow"}`)) }()
	waitFor(t, func() bool { return f.connections.Load() == 1 })
	if r := c.request("cancel_operation", json.RawMessage(`{}`)); stringField(r.fields, "state") != "succeeded" {
		t.Fatalf("cancel: %s", r.raw)
	}
	close(release)
	<-slow
	if n := f.connections.Load(); n != 2 {
		t.Errorf("%d connections, want 2", n)
	}
}

// TestBridge runs the whole command against the fake Dolgate.
func TestBridge(t *testing.T) {
	f := startFake(t, func(conn, req int, line []byte) action {
		if strings.Contains(string(line), "get_status") {
			return keep(`{"version":1,"ready":false,"reason":"approval_required","mcpEnabled":true,"nextStep":"Allow it in Dolgate."}`)
		}
		return keep(`{"version":1,"state":"succeeded","stdout":"ok"}`)
	})
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_status","_meta":{"progressToken":"p"}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"run_command","arguments":{"hostId":"h","command":"true","requestId":"r"}}}`,
	}, "\n") + "\n"
	cmd := childCommand(t, "--socket", f.path)
	cmd.Stdin = strings.NewReader(input)
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("bridge: %v", err)
	}
	messages := readLines(t, strings.NewReader(string(output)))
	found := byID(messages)
	if len(messages) != 5 || found["1"]["result"].(map[string]any)["protocolVersion"] != "2025-06-18" {
		t.Fatalf("messages %v", messages)
	}
	status, isError := toolText(t, found["2"])
	if isError || status["nextStep"] != "Allow it in Dolgate." || status["mcpEnabled"] != true {
		t.Errorf("get_status %v", status)
	}
	if result, isError := toolText(t, found["3"]); isError || result["stdout"] != "ok" {
		t.Errorf("run_command %v", result)
	}
}
