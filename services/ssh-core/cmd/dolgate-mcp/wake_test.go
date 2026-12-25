package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestMcpSetting(t *testing.T) {
	folder := t.TempDir()
	other := t.TempDir()
	hash := func(dir string) string {
		sum := sha256.Sum256([]byte(dir))
		return hex.EncodeToString(sum[:])[:16]
	}
	sockets := []string{
		"/tmp/dolgate-501-" + hash(folder) + "/mcp.sock",
		"/run/user/1000/dolgate-" + hash(folder) + "/mcp.sock",
		`\\.\pipe\dolgate-hong-` + hash(folder) + "-mcp",
	}
	check := func(saved string, on, known bool) {
		t.Helper()
		file := filepath.Join(folder, "external-mcp.json")
		if saved == "" {
			_ = os.Remove(file)
		} else if err := os.WriteFile(file, []byte(saved), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, socket := range sockets {
			if gotOn, gotKnown := mcpSetting(socket, []string{other, folder}); gotOn != on || gotKnown != known {
				t.Errorf("%s with %q: on %v known %v", socket, saved, gotOn, gotKnown)
			}
		}
	}
	check(`{"enabled":true,"agents":[]}`, true, true)
	check(`{"enabled":false,"agents":[]}`, false, true)
	check(`{"agents":[]}`, false, true)
	check(`{"enabled":"yes"}`, false, true)
	check(`{"enabled":true`, false, true)
	check("", false, true) // MCP was never turned on
	// Another Dolgate's socket: a development run, or another data folder.
	if on, known := mcpSetting(sockets[0], []string{other}); on || known {
		t.Errorf("another folder: on %v known %v", on, known)
	}
}

func TestBundleOf(t *testing.T) {
	for bridge, app := range map[string]string{
		"/Applications/Dolgate.app/Contents/Resources/bin/dolgate-mcp":              "/Applications/Dolgate.app",
		"/Users/hong/Applications/Dolgate 2.app/Contents/Resources/bin/dolgate-mcp": "/Users/hong/Applications/Dolgate 2.app",
		"/Users/hong/Dolgate/apps/desktop/.tmp/mcp/dolgate-mcp":                     "",
		"/opt/Dolgate/resources/bin/dolgate-mcp":                                    "",
		"/tmp/x/Contents/Resources/bin/dolgate-mcp":                                 "",
	} {
		if got := bundleOf(bridge); got != app {
			t.Errorf("%s: %q, want %q", bridge, got, app)
		}
	}
	// This test binary does not belong to an installed Dolgate.
	if app := installedApp(); app != "" {
		t.Errorf("installedApp %q", app)
	}
	if reason := launchInstalled("/tmp/none.sock"); reason != "app_unreachable" {
		t.Errorf("launchInstalled %q", reason)
	}
}

func TestDesktopEnv(t *testing.T) {
	got := desktopEnv([]string{
		"HOME=/home/hong", "PATH=/usr/bin", "LANG=ko_KR.UTF-8", "LC_ALL=ko_KR.UTF-8", "DISPLAY=:0", "XDG_RUNTIME_DIR=/run/user/1000", "GTK_IM_MODULE=ibus", "XMODIFIERS=@im=ibus",
		"ELECTRON_RUN_AS_NODE=1", "NODE_OPTIONS=--inspect", "CLAUDECODE=1", "ANTHROPIC_API_KEY=x", "HOMEBREW=1", "DOLSSH_USER_DATA_DIR=/tmp/x", "EMPTY=", "broken",
	})
	want := []string{"HOME=/home/hong", "PATH=/usr/bin", "LANG=ko_KR.UTF-8", "LC_ALL=ko_KR.UTF-8", "DISPLAY=:0", "XDG_RUNTIME_DIR=/run/user/1000", "GTK_IM_MODULE=ibus", "XMODIFIERS=@im=ibus"}
	if !slices.Equal(got, want) {
		t.Errorf("kept %v", got)
	}
	if none := desktopEnv(nil); none == nil {
		t.Error("an empty environment must not be nil: exec would pass on the agent's")
	}
}
