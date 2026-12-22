package main

import (
	"errors"
	"strings"
)

// peer is the program that started a bridge, as --identify prints it.
type peer struct {
	Team        string `json:"team"`
	ID          string `json:"id"`
	Path        string `json:"path"`
	ProductPath bool   `json:"productPath"`
	PID         int    `json:"pid"` // the bridge's own pid
	// PPID is set on Linux only and Writable on Linux and for unsigned
	// programs on macOS, so macOS prints what it always printed for signed
	// ones. PPID is the bridge's parent that was checked: Dolgate refuses a
	// request whose bridge was started by another process (see
	// client.parent). Writable says whether another user can change the
	// program or its folder.
	PPID     int   `json:"ppid,omitempty"`
	Writable *bool `json:"writable,omitempty"`
}

var (
	errUnidentified = errors.New("dolgate-mcp: peer not identified")
	errUnsupported  = errors.New("dolgate-mcp: --identify is not supported on this platform")
)

const (
	claudeTeam    = "Q6L2SF6YDW"
	claudeDesktop = "com.anthropic.claudefordesktop"
	claudeCode    = "com.anthropic.claude-code"
	// claudeHelper is the helper Claude Desktop starts MCP servers with.
	claudeHelper = "disclaimer"
)

// products binds each known signing identifier to the place its product keeps
// the executable, so the same signed file elsewhere is not taken for the
// product.
var products = map[string]string{
	claudeHelper:       "Claude.app/Contents/Helpers/disclaimer",
	"codex":            "codex",
	"com.openai.codex": "Codex.app/Contents/MacOS/Codex",
	claudeDesktop:      "Claude.app/Contents/MacOS/Claude",
	claudeCode:         "claude",
}

func isProductPath(id, path string) bool {
	if suffix, ok := products[id]; ok && strings.HasSuffix(path, "/"+suffix) {
		return true
	}
	return id == claudeCode && strings.Contains(path, "/claude/versions/")
}

// editor is a code editor app whose agent starts MCP servers from a program
// inside its own bundle (the extension host helper or a bundled agent
// server).
type editor struct {
	bundle string // the app bundle's folder name
	id     string // the app's bundle identifier, reported for any program inside it
}

// editors are told apart by team and by the bundle the program sits in, not by
// signing identifier: all helpers of VS Code and Antigravity share one
// identifier, and Cursor's helpers carry a stale one that changes. Other apps
// the same team signs live in other bundles.
var editors = map[string][]editor{
	"UBF8T346G9": { // Microsoft
		{bundle: "Visual Studio Code.app", id: "com.microsoft.VSCode"},
		{bundle: "Visual Studio Code - Insiders.app", id: "com.microsoft.VSCodeInsiders"},
	},
	"VDXQ22DGB9": {{bundle: "Cursor.app", id: "com.todesktop.230313mzl4w4u92"}},
	"EQHXZ8M8AV": {{bundle: "Antigravity.app", id: "com.google.antigravity"}}, // Google
}

// editorApp reports the editor app that holds the program at path, when the
// editor's team signed it.
func editorApp(team, path string) (string, bool) {
	for _, app := range editors[team] {
		if strings.Contains(path, "/"+app.bundle+"/Contents/") {
			return app.id, true
		}
	}
	return "", false
}

// claudeAppPath returns the app executable of the bundle that holds the
// disclaimer helper at helperPath: X.app/Contents/Helpers/disclaimer belongs
// to X.app/Contents/MacOS/Claude.
func claudeAppPath(helperPath string) (string, bool) {
	bundle, ok := strings.CutSuffix(helperPath, ".app/Contents/Helpers/disclaimer")
	return bundle + ".app/Contents/MacOS/Claude", ok
}

// signer is who signed a running program.
type signer struct {
	team, id string
}

// process is what must not change while a process and its parents are
// checked. The kernel gives every process a uniqueID that is never reused
// and survives exec, and a version that changes on every fork and exec. So
// a reused pid, a reparented process and a process that ran exec all show up
// as a change.
type process struct {
	pid, ppid      int
	start          [2]uint64 // seconds and microseconds
	uniqueID       uint64
	parentUniqueID uint64
	version        int32
	// forkVersion is the version the parent had when it forked this process.
	// Kernels before macOS 15.4 do not record it and report 0.
	forkVersion int32
}

// unsignedTeam is the team --identify prints on macOS for a program without a
// team signature: unsigned, ad-hoc signed (Homebrew builds) or an Apple
// system program (/bin/zsh). Such programs are told apart by the path of
// their executable, as on Linux, and never approved automatically: Dolgate
// asks once per program.
const unsignedTeam = "unsigned"

// processTable reads running processes. Tests use a fake one.
type processTable struct {
	process func(pid int) (process, bool)
	path    func(pid int) (string, bool)
	signer  func(pid int) (signer, bool)
	// writable reports whether another user can change the program at path,
	// its folder or the folder its versions sit in. Only unsigned programs
	// are checked; nil counts nothing as writable.
	writable func(path string) bool
	// forkVersions is set when the kernel records forkVersion. Without it, a
	// program that forked and then ran exec of a signed product cannot be
	// told from that product.
	forkVersions bool
}

// describe reports the program that started process pid. version is
// the bridge's version from its audit token, so the process checked is the
// one that holds the connection. Every process is read again after its
// parent was checked, so none of them can be reparented, exit or run exec
// unnoticed in between.
func (t processTable) describe(pid int, version int32) (*peer, error) {
	bridge, ok := t.process(pid)
	if !ok || bridge.version != version {
		return nil, errUnidentified
	}
	parent, who, path, ok := t.parent(bridge)
	if !ok {
		return nil, errUnidentified
	}
	if who.team == "" {
		// No team signature: the path names the program, as on Linux.
		writable := t.writable != nil && t.writable(path)
		if after, ok := t.process(pid); !ok || after != bridge {
			return nil, errUnidentified
		}
		return &peer{Team: unsignedTeam, ID: unsignedID(path), Path: path, PID: pid, Writable: &writable}, nil
	}
	id := who.id
	product := isProductPath(id, path)
	if id == claudeHelper && !t.startedByClaude(parent, who, path) {
		product = false
	}
	// A program inside a known editor's bundle, signed by its team, is that
	// editor: report the app, whichever of its helpers started the bridge.
	if app, ok := editorApp(who.team, path); ok {
		id, product = app, true
	}
	if after, ok := t.process(pid); !ok || after != bridge {
		return nil, errUnidentified
	}
	return &peer{Team: who.team, ID: id, Path: path, ProductPath: product, PID: pid}, nil
}

// parent reads the process that forked child, with its signer and
// executable, and makes sure it still runs the program that forked child. A
// program without a team signature has an empty signer.
func (t processTable) parent(child process) (process, signer, string, bool) {
	if child.ppid <= 1 {
		return process{}, signer{}, "", false
	}
	before, ok := t.process(child.ppid)
	if !ok || !t.forked(before, child) {
		return process{}, signer{}, "", false
	}
	who, signed := t.signer(child.ppid)
	path, found := t.path(child.ppid)
	after, ok := t.process(child.ppid)
	if !ok || after != before || !found {
		return process{}, signer{}, "", false
	}
	if !signed {
		who = signer{}
	}
	return before, who, path, true
}

// unsignedID is the part of an unsigned program's approval key that names it:
// its path, with the folder that holds the version as "*" for installs that
// keep each version apart, so updating them keeps the approval. Homebrew keeps
// .../Cellar/<formula>/<version>/... and nvm .../.nvm/versions/node/<version>/...
func unsignedID(exe string) string {
	elems := strings.Split(exe, "/")
	for i := range elems {
		switch {
		case elems[i] == "Cellar" && i+3 < len(elems) && elems[i+1] != "" && elems[i+2] != "":
			elems[i+2] = "*"
			return strings.Join(elems, "/")
		case elems[i] == ".nvm" && i+4 < len(elems) && elems[i+1] == "versions" && elems[i+2] == "node" && elems[i+3] != "":
			elems[i+3] = "*"
			return strings.Join(elems, "/")
		}
	}
	return exe
}

// unsignedFolder is the folder an approval with "*" covers versions in: whoever
// may add a version there adds a program the approval lets in.
func unsignedFolder(exe string) (string, bool) {
	elems := strings.Split(unsignedID(exe), "/")
	for i, elem := range elems {
		if elem == "*" {
			return strings.Join(elems[:i], "/"), true
		}
	}
	return "", false
}

// forked reports whether parent forked child and has not run exec since.
// Before macOS 15.4 only the first is known, which leaves the exec open there.
func (t processTable) forked(parent, child process) bool {
	if child.parentUniqueID != parent.uniqueID {
		return false
	}
	return !t.forkVersions || (child.forkVersion != 0 && child.forkVersion == parent.version)
}

// startedByClaude reports whether the disclaimer helper was started by the
// Claude app of its own bundle. Any program can run the helper, so the
// helper alone proves nothing.
func (t processTable) startedByClaude(helper process, helperSigner signer, helperPath string) bool {
	appPath, ok := claudeAppPath(helperPath)
	if !ok || helperSigner.team != claudeTeam {
		return false
	}
	_, app, path, ok := t.parent(helper)
	after, found := t.process(helper.pid)
	return ok && found && after == helper &&
		app.team == claudeTeam && app.id == claudeDesktop && path == appPath
}
