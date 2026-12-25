package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

// A call that finds Dolgate closed opens it and waits until it can answer, so
// an agent that works on its own does not stop there. startApp opens it on
// each system.

const (
	// openedByAgent tells Dolgate that a call opened it, so its window stays
	// out of the way of the program the user is typing in
	// (apps/desktop/src/main/app-runtime-policy.ts).
	openedByAgent = "--opened-by-agent"
	// openTimeout bounds opening Dolgate and waiting until it knows whether
	// the user is signed in. Some clients give up on a call after a minute.
	openTimeout = 40 * time.Second
	openPoll    = 250 * time.Millisecond
	// reopenAfter: when Dolgate answered less than this ago and is closed now,
	// the user closed it while the agent worked, so it stays closed. A Dolgate
	// that did not start is not opened again sooner either.
	reopenAfter = 2 * time.Minute
)

// dataName is the folder that holds Dolgate's data in the user's folder for
// application data: the name in apps/desktop/package.json. A test build can
// name another one.
var dataName = "@dolssh/desktop"

// notRunning reports whether nothing listens at the socket: it does not exist,
// or a Dolgate that ended abruptly left it behind. After any other error
// Dolgate may well be running.
func notRunning(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)
}

// open opens Dolgate and connects to it, or returns the reason why it did not.
func (c *client) open(deadline time.Time) (net.Conn, string) {
	c.opening.Lock()
	defer c.opening.Unlock()
	// Another call may have opened it while this one waited for the lock.
	if conn, err := dial(c.path, c.timeout); err == nil {
		return conn, ""
	}
	c.mu.Lock()
	answered, opened := c.answered, c.opened
	c.mu.Unlock()
	if time.Since(answered) < reopenAfter {
		return nil, "app_closed"
	}
	if time.Since(opened) < reopenAfter {
		return nil, "app_unreachable"
	}
	if reason := c.launch(); reason != "" {
		return nil, reason
	}
	c.mu.Lock()
	c.opened = time.Now()
	c.mu.Unlock()
	for time.Now().Before(deadline) {
		time.Sleep(openPoll)
		if conn, err := dial(c.path, c.timeout); err == nil {
			return conn, ""
		}
	}
	return nil, "app_unreachable"
}

// launchInstalled starts the Dolgate that this bridge came with. It returns ""
// or the reason why it left Dolgate closed: MCP is off there, or this bridge
// does not belong to an installed Dolgate that uses the socket.
func launchInstalled(socket string) string {
	app := installedApp()
	if app == "" {
		return "app_unreachable"
	}
	on, known := mcpSetting(socket, dataFolders())
	switch {
	case !known:
		return "app_unreachable"
	case !on:
		return "mcp_disabled"
	case startApp(app) != nil:
		return "app_unreachable"
	}
	return ""
}

// mcpSetting reads from Dolgate's settings whether MCP is on. The socket's
// name has a hash of the folder that holds them (external-mcp/service.ts), so
// the settings of a Dolgate that listens elsewhere are left alone, and known
// is false.
func mcpSetting(socket string, folders []string) (on, known bool) {
	for _, dir := range folders {
		sum := sha256.Sum256([]byte(dir))
		if !strings.Contains(socket, "-"+hex.EncodeToString(sum[:])[:16]) {
			continue
		}
		var saved struct {
			Enabled bool `json:"enabled"`
		}
		data, err := os.ReadFile(filepath.Join(dir, "external-mcp.json"))
		return err == nil && json.Unmarshal(data, &saved) == nil && saved.Enabled, true
	}
	return false, false
}

// bundleOf is the app bundle that holds the bridge on macOS, or "" for a
// bridge outside of one, such as a development build.
func bundleOf(bridge string) string {
	app, ok := strings.CutSuffix(bridge, "/Contents/Resources/bin/dolgate-mcp")
	if !ok || !strings.HasSuffix(app, ".app") {
		return ""
	}
	return app
}

// desktopEnv keeps what a program started from the desktop gets, for the
// systems where the app inherits the bridge's environment. The rest belongs to
// the agent: its tokens and settings, and some of those would keep Dolgate
// from starting (ELECTRON_RUN_AS_NODE).
func desktopEnv(env []string) []string {
	names := []string{"HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XMODIFIERS", "DBUS_SESSION_BUS_ADDRESS", "DESKTOP_SESSION", "SSH_AUTH_SOCK"}
	prefixes := []string{"LC_", "XDG_", "GDK_", "GTK_", "QT_", "GNOME_", "KDE_"}
	kept := []string{}
	for _, pair := range env {
		name, _, _ := strings.Cut(pair, "=")
		if slices.Contains(names, name) || slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(name, p) }) {
			kept = append(kept, pair)
		}
	}
	return kept
}
