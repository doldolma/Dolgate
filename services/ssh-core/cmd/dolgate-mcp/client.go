package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
)

const (
	// exchangeTimeout bounds connecting and each single write and read.
	exchangeTimeout = 16 * time.Second
	// maxReply stops reading a reply once 8 MiB have arrived.
	maxReply = 8 << 20
)

// maxSocketPath is the size of sockaddr_un.sun_path, which holds the path
// and its terminating NUL.
var maxSocketPath = len(syscall.RawSockaddrUnix{}.Path)

var errUnverified = errors.New("dolgate-mcp: server not verified")

// client sends tool calls to Dolgate. It keeps one idle connection for the
// next call. Concurrent calls use connections of their own, so a cancel never
// waits behind a running command.
type client struct {
	path    string
	owner   string // random per bridge process; Dolgate ties operations to it
	timeout time.Duration
	alive   func(net.Conn) bool
	// parent is the pid of the program that started the bridge on Linux,
	// and 0 elsewhere. Every request names it, so Dolgate can tell when the
	// parent it identified is not that program (see startedBy).
	parent int
	// orphaned reports that the program that started the bridge exited.
	orphaned func() bool
	// launch starts the installed Dolgate (launchInstalled), and patience is
	// how long a call waits for it (openTimeout).
	launch   func() string
	patience time.Duration
	opening  sync.Mutex // held by the call that opens Dolgate

	mu       sync.Mutex
	idle     net.Conn
	answered time.Time // when Dolgate last answered
	opened   time.Time // when this bridge last opened Dolgate
}

func newClient(path string) *client {
	parent, orphaned := startedBy()
	return &client{path: path, owner: strings.ToUpper(uuid.NewString()), timeout: exchangeTimeout, alive: connAlive, parent: parent, orphaned: orphaned, launch: func() string { return launchInstalled(path) }, patience: openTimeout}
}

// startedBy returns the program that started the bridge and a check whether
// it exited. Linux then gives the bridge to PID 1 or to a subreaper, such as
// systemd --user in a desktop session, which Dolgate would take for the
// program that started the bridge. The check keeps such a bridge from
// opening connections, and the pid in each request covers a program that
// exits after the bridge connected, before Dolgate identified it. macOS
// gives the bridge to launchd, which --identify refuses, so only Linux
// needs either.
func startedBy() (int, func() bool) {
	if runtime.GOOS != "linux" {
		return 0, func() bool { return false }
	}
	parent := os.Getppid()
	return parent, func() bool { return os.Getppid() != parent }
}

type forwardRequest struct {
	KeepAlive  bool            `json:"keepAlive"`
	Owner      string          `json:"owner"`
	MinVersion int             `json:"minVersion"`
	MaxVersion int             `json:"maxVersion"`
	Name       string          `json:"name"`
	Arguments  json.RawMessage `json:"arguments"`
	Version    int             `json:"version"`
	// Parent is client.parent, left out where it is 0 (not Linux).
	Parent int `json:"ppid,omitempty"`
}

func (c *client) request(name string, arguments json.RawMessage) reply {
	if len(c.path) >= maxSocketPath {
		return failure("invalid_path")
	}
	line := encodeLine(forwardRequest{KeepAlive: true, Owner: c.owner, MinVersion: 1, MaxVersion: 1, Name: name, Arguments: arguments, Version: 1, Parent: c.parent})
	deadline := time.Now().Add(c.patience)
	for {
		answer := c.send(line, deadline)
		// Dolgate does not look at a call before it knows whether the user is
		// signed in, a few seconds after it opened. Nothing ran, so the call
		// can be sent again.
		if stringField(answer.fields, "reason") != "app_starting" || !time.Now().Before(deadline) {
			return answer
		}
		time.Sleep(openPoll)
	}
}

// send sends one request line and returns Dolgate's reply.
func (c *client) send(line []byte, deadline time.Time) reply {
	conn := c.take()
	reused := conn != nil
	for {
		if conn == nil {
			var reason string
			if conn, reason = c.connect(deadline); conn == nil {
				return failure(reason)
			}
		}
		data, retry := c.exchange(conn, line, reused)
		if len(data) > 0 {
			c.mu.Lock()
			c.answered = time.Now()
			c.mu.Unlock()
		}
		if !retry {
			return parseReply(data)
		}
		// Dolgate closes a connection after a minute without requests, which
		// can cross a request sent on it. Retry once on a fresh connection;
		// requestId keeps the retry from running an operation twice.
		conn, reused = nil, false
	}
}

func (c *client) take() net.Conn {
	c.mu.Lock()
	defer c.mu.Unlock()
	conn := c.idle
	c.idle = nil
	if conn != nil && !c.alive(conn) {
		conn.Close()
		return nil
	}
	return conn
}

func (c *client) release(conn net.Conn) {
	_ = conn.SetDeadline(time.Time{})
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.idle == nil {
		c.idle = conn
	} else {
		conn.Close()
	}
}

// connect connects to Dolgate, and opens it first when it is closed.
func (c *client) connect(deadline time.Time) (net.Conn, string) {
	// Dolgate identifies each new connection by the bridge's parent. A bridge
	// whose parent exited keeps the connection it has but opens no other: its
	// answers would go to a client that is gone.
	if c.orphaned() {
		return nil, "unverified_client"
	}
	conn, err := dial(c.path, c.timeout)
	if err != nil {
		reason := "app_unreachable"
		if notRunning(err) {
			conn, reason = c.open(deadline)
		}
		if conn == nil {
			return nil, reason
		}
		if c.orphaned() {
			conn.Close()
			return nil, "unverified_client"
		}
	}
	if verifyServer(conn) != nil {
		conn.Close()
		return nil, "unverified_server"
	}
	return conn, ""
}

// exchange sends one request line and reads the reply. A reply that ends with
// a newline leaves the connection idle for the next call; any other ending
// closes it. retry reports a reused connection that failed before the first
// reply byte.
func (c *client) exchange(conn net.Conn, line []byte, reused bool) (data []byte, retry bool) {
	_ = conn.SetWriteDeadline(time.Now().Add(c.timeout))
	if _, err := conn.Write(line); err != nil {
		conn.Close()
		return nil, reused
	}
	block := make([]byte, 8192)
	var err error
	for len(data) < maxReply {
		_ = conn.SetReadDeadline(time.Now().Add(c.timeout))
		var n int
		n, err = conn.Read(block)
		data = append(data, block[:n]...)
		if n > 0 && block[n-1] == '\n' {
			c.release(conn)
			return data, false
		}
		if err != nil {
			break
		}
	}
	conn.Close()
	return data, reused && len(data) == 0 && !errors.Is(err, os.ErrDeadlineExceeded)
}

// parseReply accepts a JSON object of protocol version 1.
func parseReply(data []byte) reply {
	var compact bytes.Buffer
	var fields map[string]json.RawMessage
	if json.Compact(&compact, data) != nil || json.Unmarshal(compact.Bytes(), &fields) != nil || fields == nil {
		return failure("app_unreachable")
	}
	var version float64
	if json.Unmarshal(fields["version"], &version) != nil || version != 1 {
		return failure("protocol_mismatch")
	}
	return reply{raw: compact.Bytes(), fields: fields}
}
