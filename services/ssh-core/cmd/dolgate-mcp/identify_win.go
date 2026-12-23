package main

import (
	"slices"
	"strings"
)

// Windows tells programs apart by their Authenticode signature: the publisher
// that signed the executable, which Windows checks up to a trusted root.
// Dolgate itself has no certificate, so the bridge checks Dolgate by where it
// is installed instead (verifyServer). A program without a signature of its
// own is told apart by its path, as on Linux and for unsigned programs on
// macOS. These rules hold no system calls, so every platform tests them;
// identify_windows.go reads the processes.

// windowsTeam is the team --identify reports for a program signed by
// publisher. "win:" keeps it apart from macOS team IDs; the key is
// "<team>/<id>", so the publisher carries no slash.
func windowsTeam(publisher string) string {
	return "win:" + strings.ReplaceAll(publisher, "/", " ")
}

// windowsProductRule is an app Dolgate knows on Windows: who signs it, its
// executable and the folders it is installed in (lower case, backslashes). A
// packaged (MSIX) app's folder is named after its version, so only the start
// of that name is given.
type windowsProductRule struct {
	publishers []string
	exe        string
	id         string
	folders    []string
}

// windowsProducts report the same ids as on macOS where the product is the
// same. Publishers and install folders are what the apps are known to use;
// one that differs on a real machine only costs an approval: the program is
// then asked about once instead of allowed automatically.
var windowsProducts = []windowsProductRule{
	// Claude Desktop: the packaged app
	// (%ProgramFiles%\WindowsApps\Claude_<version>_x64__<publisher>\app) or the
	// older per-user installer (%LOCALAPPDATA%\AnthropicClaude\app-<version>).
	{
		publishers: []string{"Anthropic, PBC"},
		exe:        "claude.exe",
		id:         claudeDesktop,
		folders:    []string{`\windowsapps\claude_`, `\anthropicclaude\`},
	},
	// Claude Code: the native installer (%USERPROFILE%\.local\bin, versions
	// under ...\claude\versions), npm, or the copy Claude Desktop downloads for
	// its Code tab (%APPDATA%\Claude\claude-code\<version>\<hash>).
	{
		publishers: []string{"Anthropic, PBC"},
		exe:        "claude.exe",
		id:         claudeCode,
		folders:    []string{`\.local\bin\`, `\claude\versions\`, `\node_modules\@anthropic-ai\claude-code\`, `\claude\claude-code\`},
	},
	// Codex: npm, $CODEX_HOME, the packaged Codex/ChatGPT app
	// (%ProgramFiles%\WindowsApps\OpenAI.Codex_<version>_x64__<publisher>\app\resources)
	// or the copy that app keeps (%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>).
	{
		publishers: []string{"OpenAI", "OpenAI, L.L.C.", "OpenAI OpCo, LLC"},
		exe:        "codex.exe",
		id:         "codex",
		folders:    []string{`\node_modules\@openai\codex\`, `\.codex\`, `\windowsapps\openai.codex_`, `\openai\codex\bin\`},
	},
	{publishers: []string{"Microsoft Corporation"}, exe: "code.exe", id: "com.microsoft.VSCode", folders: []string{`\microsoft vs code\`}},
	{
		publishers: []string{"Microsoft Corporation"},
		exe:        "code - insiders.exe",
		id:         "com.microsoft.VSCodeInsiders",
		folders:    []string{`\microsoft vs code insiders\`},
	},
	{publishers: []string{"Anysphere, Inc."}, exe: "cursor.exe", id: "com.todesktop.230313mzl4w4u92", folders: []string{`\programs\cursor\`}},
	{publishers: []string{"Google LLC"}, exe: "antigravity.exe", id: "com.google.antigravity", folders: []string{`\programs\antigravity\`}},
}

// windowsProduct names the program at exe that publisher signed: a known
// product, with whether it runs from that product's install folder, or else
// its file name. A known product found elsewhere keeps the product's id with
// false, as on macOS: Dolgate then asks about that copy on its own.
func windowsProduct(publisher, exe string) (string, bool) {
	lower := strings.ToLower(exe)
	name := lower[strings.LastIndexAny(lower, `\/`)+1:]
	elsewhere := ""
	for _, rule := range windowsProducts {
		if rule.exe != name || !slices.Contains(rule.publishers, publisher) {
			continue
		}
		for _, folder := range rule.folders {
			if strings.Contains(lower, folder) {
				return rule.id, true
			}
		}
		if elsewhere == "" {
			elsewhere = rule.id
		}
	}
	if elsewhere != "" {
		return elsewhere, false
	}
	return name, false
}

// windowsApprovalID is the part of an unsigned program's approval key that
// names it: its path, with the version folder of nvm for Windows
// (%APPDATA%\nvm\v<version>\node.exe) as "*", so updating Node keeps the
// approval, as unsignedID does for nvm on macOS.
func windowsApprovalID(exe string) string {
	elems := strings.Split(exe, `\`)
	for i := 0; i+2 < len(elems); i++ {
		version := elems[i+1]
		if strings.EqualFold(elems[i], "nvm") && len(version) > 1 && version[0] == 'v' && version[1] >= '0' && version[1] <= '9' {
			elems[i+1] = "*"
			return strings.Join(elems, `\`)
		}
	}
	return exe
}

// windowsParent is the folder that holds the file or folder at p.
func windowsParent(p string) string {
	return p[:max(strings.LastIndex(p, `\`), 0)]
}

// dolgateExeWindows is where a release bridge expects the app that runs
// Dolgate: the bridge is <app>\resources\bin\dolgate-mcp.exe and the app
// <app>\dolgate.exe.
func dolgateExeWindows(bridge string) string {
	return windowsParent(windowsParent(windowsParent(bridge))) + `\dolgate.exe`
}

// winProcess is what must not change while the bridge and its parent are
// checked: a pid that is given to another process comes with another
// creation time.
type winProcess struct {
	pid, ppid uint32
	created   uint64 // 100 ns since 1601, as Windows counts
}

// winSystem reads the processes of this computer. identify_windows.go gives
// the real one, tests a fake one.
type winSystem struct {
	// client is the pid of the process on this computer that opened the pipe.
	client   func() (uint32, error)
	self     func() (string, error)
	process  func(pid uint32) (winProcess, error)
	path     func(pid uint32) (string, error)
	sameUser func(pid uint32) bool
	// signer is the publisher of a trusted signature on the executable.
	signer func(path string) (string, bool)
}

// identify reports the program that started the bridge on the other end of
// the pipe. Only the bridge's direct parent counts, as on Linux. Windows
// gives a parent's pid away once it exits, so the parent must have been
// created before the bridge, and everything is read again at the end: a
// parent that exits or gives its pid away while it is checked fails the
// check.
func (w winSystem) identify() (*peer, error) {
	pid, err := w.client()
	if err != nil || pid == 0 {
		return nil, errNoPeer
	}
	if !w.sameUser(pid) {
		return nil, errPeerUID
	}
	own, err := w.self()
	if err != nil {
		return nil, errNotBridge
	}
	if exe, err := w.path(pid); err != nil || !strings.EqualFold(exe, own) {
		return nil, errNotBridge
	}
	bridge, err := w.process(pid)
	if err != nil {
		return nil, errBridgeGone
	}
	if bridge.ppid == 0 {
		return nil, errOrphaned
	}
	parent, err := w.process(bridge.ppid)
	if err != nil || parent.created > bridge.created {
		return nil, errChanged
	}
	exe, err := w.path(bridge.ppid)
	if err != nil {
		return nil, errChanged
	}
	publisher, signed := w.signer(exe)
	bridgeAfter, bridgeErr := w.process(pid)
	if bridgeErr != nil || bridgeAfter != bridge {
		return nil, errBridgeGone
	}
	parentAfter, parentErr := w.process(bridge.ppid)
	exeAfter, exeErr := w.path(bridge.ppid)
	if parentErr != nil || parentAfter != parent || exeErr != nil || exeAfter != exe {
		return nil, errChanged
	}
	if !signed {
		return &peer{Team: unsignedTeam, ID: windowsApprovalID(exe), Path: exe, PID: int(pid)}, nil
	}
	id, product := windowsProduct(publisher, exe)
	return &peer{Team: windowsTeam(publisher), ID: id, Path: exe, ProductPath: product, PID: int(pid)}, nil
}
