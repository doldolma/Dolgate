//go:build linux || (darwin && cgo)

package main

import (
	"encoding/json"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// closedDolgate is a fake Dolgate that is not running. launch starts it after
// a moment, as if the app took that long to listen.
type closedDolgate struct {
	path     string
	launches atomic.Int32
	reply    func(conn, req int) string
}

func newClosed(t *testing.T, reply func(conn, req int) string) (*closedDolgate, *client) {
	t.Helper()
	d := &closedDolgate{reply: reply}
	f := startFake(t, func(int, int, []byte) action { return action{} })
	f.listener.Close() // removes the socket too
	d.path = f.path
	c := newClient(d.path)
	c.patience = 5 * time.Second
	c.launch = func() string {
		d.launches.Add(1)
		time.AfterFunc(400*time.Millisecond, func() { d.listen(t) })
		return ""
	}
	return d, c
}

func (d *closedDolgate) listen(t *testing.T) *fakeDolgate {
	listener, err := net.Listen("unix", d.path)
	if err != nil {
		t.Error(err)
		return nil
	}
	f := &fakeDolgate{path: d.path, listener: listener, respond: func(conn, req int, _ []byte) action { return keep(d.reply(conn, req)) }}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go f.serve(int(f.connections.Add(1)), conn)
		}
	}()
	return f
}

func ready(int, int) string { return `{"version":1,"ready":true}` }

func TestCallOpensClosedDolgate(t *testing.T) {
	d, c := newClosed(t, ready)
	// Calls at the same time open it once.
	var calls sync.WaitGroup
	for range 4 {
		calls.Go(func() {
			if r := c.request("list_hosts", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
				t.Errorf("reply %s", r.raw)
			}
		})
	}
	calls.Wait()
	if n := d.launches.Load(); n != 1 {
		t.Errorf("opened %d times", n)
	}
}

func TestCallWaitsWhileDolgateStarts(t *testing.T) {
	starting := `{"version":1,"ready":false,"reason":"app_starting","nextStep":"wait"}`
	d, c := newClosed(t, func(conn, req int) string {
		if req < 3 {
			return starting
		}
		return ready(conn, req)
	})
	if r := c.request("list_hosts", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
		t.Fatalf("reply %s", r.raw)
	}
	if n := d.launches.Load(); n != 1 {
		t.Errorf("opened %d times", n)
	}
	// It does not wait forever, and passes on what Dolgate said.
	d.reply = func(int, int) string { return starting }
	c.patience = 600 * time.Millisecond
	started := time.Now()
	r := c.request("list_hosts", json.RawMessage(`{}`))
	if elapsed := time.Since(started); reasonOf(r) != "app_starting" || elapsed < 500*time.Millisecond || elapsed > 3*time.Second {
		t.Errorf("reply %s after %v", r.raw, elapsed)
	}
}

func TestDolgateThatTheUserClosedStaysClosed(t *testing.T) {
	d, c := newClosed(t, ready)
	first := d.listen(t)
	if r := c.request("list_hosts", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" {
		t.Fatalf("reply %s", r.raw)
	}
	first.listener.Close()
	c.mu.Lock()
	c.idle.Close() // Dolgate is gone
	c.idle = nil
	c.mu.Unlock()
	r := c.request("get_operation", json.RawMessage(`{}`)).withNextStep(nextSteps)
	if reasonOf(r) != "app_closed" || !strings.Contains(stringField(r.fields, "nextStep"), "Ask the user to open it") || d.launches.Load() != 0 {
		t.Fatalf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
	// Later the user wants something new from the agent.
	c.mu.Lock()
	c.answered = time.Now().Add(-reopenAfter)
	c.mu.Unlock()
	if r := c.request("list_hosts", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" || d.launches.Load() != 1 {
		t.Fatalf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
}

func TestDolgateThatDoesNotStart(t *testing.T) {
	d, c := newClosed(t, ready)
	c.patience = 600 * time.Millisecond
	c.launch = func() string { d.launches.Add(1); return "" }
	if r := c.request("list_hosts", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Errorf("reply %s", r.raw)
	}
	// The next call does not open it again, nor wait.
	started := time.Now()
	if r := c.request("list_hosts", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" || time.Since(started) > 300*time.Millisecond {
		t.Errorf("reply %s after %v", r.raw, time.Since(started))
	}
	if n := d.launches.Load(); n != 1 {
		t.Errorf("opened %d times", n)
	}
}

func TestDolgateIsLeftClosed(t *testing.T) {
	d, c := newClosed(t, ready)
	c.launch = func() string { d.launches.Add(1); return "mcp_disabled" }
	r := c.request("get_status", json.RawMessage(`{}`)).withNextStep(nextSteps)
	if reasonOf(r) != "mcp_disabled" || !strings.Contains(stringField(r.fields, "nextStep"), "turn on MCP") {
		t.Errorf("reply %s", r.raw)
	}
	// Turning MCP on takes effect with the next call.
	c.launch = func() string { d.launches.Add(1); d.listen(t); return "" }
	if r := c.request("get_status", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" || d.launches.Load() != 2 {
		t.Errorf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
	// Only a socket that nobody listens at means that Dolgate is closed.
	busy := newClient("/dev/null/dolgate.sock")
	busy.launch = func() string { t.Error("opened Dolgate"); return "" }
	if r := busy.request("get_status", json.RawMessage(`{}`)); reasonOf(r) != "app_unreachable" {
		t.Errorf("reply %s", r.raw)
	}
}

// A Dolgate that was killed leaves its socket behind.
func TestSocketLeftBehind(t *testing.T) {
	d, c := newClosed(t, ready)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: d.path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	listener.Close()
	c.launch = func() string { d.launches.Add(1); os.Remove(d.path); d.listen(t); return "" }
	if r := c.request("list_hosts", json.RawMessage(`{}`)); string(r.fields["ready"]) != "true" || d.launches.Load() != 1 {
		t.Errorf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
}

// TestOrphanedBridgeOpensNoDolgate: nobody waits for the answer any more.
func TestOrphanedBridgeOpensNoDolgate(t *testing.T) {
	d, c := newClosed(t, ready)
	c.orphaned = func() bool { return true }
	if r := c.request("list_hosts", json.RawMessage(`{}`)); reasonOf(r) != "unverified_client" || d.launches.Load() != 0 {
		t.Errorf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
	var asked atomic.Int32
	c.orphaned = func() bool { return asked.Add(1) > 1 } // it exits while Dolgate starts
	if r := c.request("list_hosts", json.RawMessage(`{}`)); reasonOf(r) != "unverified_client" || d.launches.Load() != 1 {
		t.Errorf("reply %s, opened %d times", r.raw, d.launches.Load())
	}
}
