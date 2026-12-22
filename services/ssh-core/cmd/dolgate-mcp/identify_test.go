package main

import (
	"runtime"
	"testing"
)

func TestProductPaths(t *testing.T) {
	for _, tc := range []struct {
		id, path string
		product  bool
	}{
		{"com.anthropic.claudefordesktop", "/Applications/Claude.app/Contents/MacOS/Claude", true},
		{"com.anthropic.claudefordesktop", "/tmp/Claude", false},
		{"com.anthropic.claudefordesktop", "/Applications/MyClaude.app/Contents/MacOS/Claude", false},
		{"disclaimer", "/Applications/Claude.app/Contents/Helpers/disclaimer", true},
		{"disclaimer", "/tmp/disclaimer", false},
		{"com.anthropic.claude-code", "/Users/u/.local/bin/claude", true},
		{"com.anthropic.claude-code", "/Users/u/.local/share/claude/versions/2.1.3", true},
		{"com.anthropic.claude-code", "/Users/u/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude", true},
		{"com.anthropic.claude-code", "/tmp/notclaude", false},
		{"codex", "/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex", true},
		{"codex", "/tmp/codex-copy", false},
		{"com.openai.codex", "/Applications/Codex.app/Contents/MacOS/Codex", true},
		{"com.example.other", "/usr/local/bin/claude", false},
	} {
		if got := isProductPath(tc.id, tc.path); got != tc.product {
			t.Errorf("%s at %s: %v", tc.id, tc.path, got)
		}
	}
}

func TestClaudeAppPath(t *testing.T) {
	if app, ok := claudeAppPath("/Applications/Claude.app/Contents/Helpers/disclaimer"); !ok || app != "/Applications/Claude.app/Contents/MacOS/Claude" {
		t.Errorf("app %q %v", app, ok)
	}
	if app, ok := claudeAppPath("/Users/u/Applications/Claude Beta.app/Contents/Helpers/disclaimer"); !ok || app != "/Users/u/Applications/Claude Beta.app/Contents/MacOS/Claude" {
		t.Errorf("app %q %v", app, ok)
	}
	if _, ok := claudeAppPath("/tmp/disclaimer"); ok {
		t.Error("a helper outside an app bundle has no app")
	}
}

// fakeProcs is a process table for describe. change, when set, can alter
// what the n-th read of a pid returns, for a process that changes while it
// is checked.
type fakeProcs struct {
	procs   map[int]process
	paths   map[int]string
	signers map[int]signer
	change  func(pid, read int, p process) process
	reads   map[int]int
	// writable, when set, says whether others can change an unsigned
	// program.
	writable func(path string) bool
}

func (f *fakeProcs) table(forkVersions bool) processTable {
	f.reads = map[int]int{}
	return processTable{
		writable: f.writable,
		process: func(pid int) (process, bool) {
			p, ok := f.procs[pid]
			f.reads[pid]++
			if ok && f.change != nil {
				p = f.change(pid, f.reads[pid], p)
			}
			return p, ok
		},
		path: func(pid int) (string, bool) {
			path, ok := f.paths[pid]
			return path, ok
		},
		signer: func(pid int) (signer, bool) {
			who, ok := f.signers[pid]
			return who, ok
		},
		forkVersions: forkVersions,
	}
}

func (f *fakeProcs) edit(pid int, edit func(p *process)) {
	p := f.procs[pid]
	edit(&p)
	f.procs[pid] = p
}

const (
	appPID, helperPID, bridgePID = 10, 20, 30
	appPath                      = "/Applications/Claude.app/Contents/MacOS/Claude"
	helperPath                   = "/Applications/Claude.app/Contents/Helpers/disclaimer"
)

// claudeChain is Claude Desktop starting a bridge through its helper, as the
// kernel reports it: each child holds its parent's uniqueID and the version
// its parent had when it forked.
func claudeChain() *fakeProcs {
	return &fakeProcs{
		procs: map[int]process{
			appPID:    {pid: appPID, ppid: 1, start: [2]uint64{100, 1}, uniqueID: 1000, parentUniqueID: 1, version: 5000, forkVersion: 7},
			helperPID: {pid: helperPID, ppid: appPID, start: [2]uint64{200, 2}, uniqueID: 1001, parentUniqueID: 1000, version: 5002, forkVersion: 5000},
			bridgePID: {pid: bridgePID, ppid: helperPID, start: [2]uint64{300, 3}, uniqueID: 1002, parentUniqueID: 1001, version: 5004, forkVersion: 5002},
		},
		paths:   map[int]string{appPID: appPath, helperPID: helperPath, bridgePID: "/Users/u/dolgate-mcp"},
		signers: map[int]signer{appPID: {claudeTeam, claudeDesktop}, helperPID: {claudeTeam, claudeHelper}},
	}
}

func TestDescribe(t *testing.T) {
	// changeOn makes the read-th read of pid return the process as edited.
	changeOn := func(pid, read int, edit func(p *process)) func(f *fakeProcs) {
		return func(f *fakeProcs) {
			f.change = func(got, n int, p process) process {
				if got == pid && n == read {
					edit(&p)
				}
				return p
			}
		}
	}
	other := signer{"ABCDE12345", "com.example.tool"}
	for _, tc := range []struct {
		name string
		// oldKernel is a kernel before macOS 15.4, which does not record
		// fork versions.
		oldKernel bool
		modify    func(f *fakeProcs)
		version   int32 // from the audit token; 0 for the bridge's own
		fails     bool
		product   bool
	}{
		{name: "Claude Desktop", product: true},
		{name: "Claude Desktop before macOS 15.4", oldKernel: true, product: true},
		{name: "Claude Code", product: true, modify: func(f *fakeProcs) {
			f.signers[helperPID] = signer{claudeTeam, claudeCode}
			f.paths[helperPID] = "/Users/u/.local/share/claude/versions/2.1.101"
		}},
		{name: "Claude Code elsewhere", modify: func(f *fakeProcs) {
			f.signers[helperPID] = signer{claudeTeam, claudeCode}
			f.paths[helperPID] = "/tmp/claude-copy"
		}},

		{name: "helper started by an unsigned program", modify: func(f *fakeProcs) {
			delete(f.signers, appPID)
			f.paths[appPID] = "/bin/zsh"
		}},
		{name: "helper started by another signed program", modify: func(f *fakeProcs) { f.signers[appPID] = other }},
		{name: "helper started by a Claude of another team", modify: func(f *fakeProcs) { f.signers[appPID] = signer{other.team, claudeDesktop} }},
		{name: "helper started by the Claude of another bundle", modify: func(f *fakeProcs) {
			f.paths[appPID] = "/Applications/Claude 2.app/Contents/MacOS/Claude"
		}},
		{name: "helper outside an app bundle", modify: func(f *fakeProcs) { f.paths[helperPID] = "/tmp/disclaimer" }},
		{name: "helper signed by another team", modify: func(f *fakeProcs) { f.signers[helperPID] = signer{other.team, claudeHelper} }},
		{name: "helper reparented to launchd", modify: func(f *fakeProcs) { f.edit(helperPID, func(p *process) { p.ppid = 1 }) }},

		// A program forks and then runs exec of a signed product to pose as
		// the parent of what it forked.
		{name: "Claude ran exec after forking the helper", modify: func(f *fakeProcs) { f.edit(appPID, func(p *process) { p.version = 6000 }) }},
		{name: "helper ran exec after forking the bridge", fails: true, modify: func(f *fakeProcs) { f.edit(helperPID, func(p *process) { p.version = 6000 }) }},
		{name: "both ran exec before macOS 15.4", oldKernel: true, product: true, modify: func(f *fakeProcs) {
			f.edit(appPID, func(p *process) { p.version = 6001 })
			f.edit(helperPID, func(p *process) { p.version = 6000 })
		}},
		{name: "bridge without fork version", fails: true, modify: func(f *fakeProcs) { f.edit(bridgePID, func(p *process) { p.forkVersion = 0 }) }},
		{name: "helper without fork version", modify: func(f *fakeProcs) { f.edit(helperPID, func(p *process) { p.forkVersion = 0 }) }},

		{name: "another program at the bridge's pid", version: 9999, fails: true},
		{name: "helper's pid reused", fails: true, modify: func(f *fakeProcs) { f.edit(helperPID, func(p *process) { p.uniqueID = 2001 }) }},
		{name: "Claude's pid reused", modify: func(f *fakeProcs) { f.edit(appPID, func(p *process) { p.uniqueID = 2000 }) }},
		{name: "helper's pid reused before macOS 15.4", oldKernel: true, fails: true, modify: func(f *fakeProcs) {
			f.edit(helperPID, func(p *process) { p.uniqueID = 2001 })
		}},
		{name: "bridge reparented to launchd", fails: true, modify: func(f *fakeProcs) { f.edit(bridgePID, func(p *process) { p.ppid = 1 }) }},
		{name: "parent without a path", fails: true, modify: func(f *fakeProcs) { delete(f.paths, helperPID) }},
		{name: "parent gone", fails: true, modify: func(f *fakeProcs) { delete(f.procs, helperPID) }},

		// Changes between the first and the last read of a process.
		{name: "bridge reparented while checked", fails: true, modify: changeOn(bridgePID, 2, func(p *process) { p.ppid = 1 })},
		{name: "helper ran exec while its signature was read", fails: true, modify: changeOn(helperPID, 2, func(p *process) { p.version++ })},
		{name: "helper restarted while Claude was checked", modify: changeOn(helperPID, 3, func(p *process) { p.start[1]++ })},
		{name: "Claude ran exec while its signature was read", modify: changeOn(appPID, 2, func(p *process) { p.version++ })},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := claudeChain()
			if tc.oldKernel {
				for pid := range f.procs {
					f.edit(pid, func(p *process) { p.forkVersion = 0 })
				}
			}
			if tc.modify != nil {
				tc.modify(f)
			}
			version := tc.version
			if version == 0 {
				version = f.procs[bridgePID].version
			}
			got, err := f.table(!tc.oldKernel).describe(bridgePID, version)
			if tc.fails {
				if err == nil {
					t.Fatalf("identified %+v", *got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			want := peer{Team: f.signers[helperPID].team, ID: f.signers[helperPID].id, Path: f.paths[helperPID], ProductPath: tc.product, PID: bridgePID}
			if *got != want {
				t.Errorf("got %+v, want %+v", *got, want)
			}
		})
	}
}

// 팀 서명이 없는 프로그램(서명 없음, 간이 서명, /bin/zsh 같은 Apple 기본 프로그램)은 Linux 처럼 실행 파일
// 위치로 알린다. 다른 사용자가 고칠 수 있는지도 함께 알리고, 확인하는 동안 바뀐 프로세스는 그대로 거절한다.
func TestUnsignedParent(t *testing.T) {
	const node = "/opt/homebrew/Cellar/node/22.3.0/bin/node"
	for _, tc := range []struct {
		name     string
		path     string
		writable bool
		modify   func(f *fakeProcs)
		fails    bool
		id       string
	}{
		{name: "an unsigned program", path: "/Users/u/bin/agent", id: "/Users/u/bin/agent"},
		{name: "a Homebrew program keeps its approval across versions", path: node, id: "/opt/homebrew/Cellar/node/*/bin/node"},
		{name: "others can change it", path: "/Users/u/bin/agent", writable: true, id: "/Users/u/bin/agent"},
		{name: "without a path", path: "", fails: true},
		{name: "ran exec while it was read", path: "/Users/u/bin/agent", fails: true,
			modify: func(f *fakeProcs) {
				f.change = func(pid, n int, p process) process {
					if pid == helperPID && n == 2 {
						p.version++
					}
					return p
				}
			}},
		{name: "the bridge changed while it was checked", path: "/Users/u/bin/agent", fails: true,
			modify: func(f *fakeProcs) {
				f.change = func(pid, n int, p process) process {
					if pid == bridgePID && n == 2 {
						p.ppid = 1
					}
					return p
				}
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := claudeChain()
			delete(f.signers, helperPID)
			if tc.path == "" {
				delete(f.paths, helperPID)
			} else {
				f.paths[helperPID] = tc.path
			}
			var asked string
			f.writable = func(path string) bool {
				asked = path
				return tc.writable
			}
			if tc.modify != nil {
				tc.modify(f)
			}
			got, err := f.table(true).describe(bridgePID, f.procs[bridgePID].version)
			if tc.fails {
				if err == nil {
					t.Fatalf("identified %+v", *got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.Team != unsignedTeam || got.ID != tc.id || got.Path != tc.path || got.ProductPath || got.PID != bridgePID {
				t.Errorf("got %+v", *got)
			}
			if got.Writable == nil || *got.Writable != tc.writable || asked != tc.path {
				t.Errorf("writable %v, asked about %q", got.Writable, asked)
			}
		})
	}
}

func TestUnsignedID(t *testing.T) {
	for _, tc := range []struct{ path, id, folder string }{
		{"/opt/homebrew/Cellar/node/22.3.0/bin/node", "/opt/homebrew/Cellar/node/*/bin/node", "/opt/homebrew/Cellar/node"},
		{"/usr/local/Cellar/python@3.12/3.12.4/Frameworks/Python.framework/Versions/3.12/bin/python3.12",
			"/usr/local/Cellar/python@3.12/*/Frameworks/Python.framework/Versions/3.12/bin/python3.12", "/usr/local/Cellar/python@3.12"},
		{"/Users/u/.nvm/versions/node/v22.3.0/bin/node", "/Users/u/.nvm/versions/node/*/bin/node", "/Users/u/.nvm/versions/node"},
		{"/bin/zsh", "/bin/zsh", ""},
		{"/Users/u/go/bin/agent", "/Users/u/go/bin/agent", ""},
		// Too short to hold a version and a program.
		{"/opt/homebrew/Cellar/node/22.3.0", "/opt/homebrew/Cellar/node/22.3.0", ""},
		{"/Users/u/.nvm/versions/node/v22.3.0", "/Users/u/.nvm/versions/node/v22.3.0", ""},
		{"/Users/u/.nvm/versions/python/3.12/bin/python", "/Users/u/.nvm/versions/python/3.12/bin/python", ""},
	} {
		if got := unsignedID(tc.path); got != tc.id {
			t.Errorf("%s: id %q, want %q", tc.path, got, tc.id)
		}
		folder, ok := unsignedFolder(tc.path)
		if folder != tc.folder || ok != (tc.folder != "") {
			t.Errorf("%s: folder %q %v, want %q", tc.path, folder, ok, tc.folder)
		}
	}
}

// 편집기(VS Code·Cursor·Antigravity)는 앱 묶음 안의 도우미나 에이전트 서버가 MCP 서버를 띄운다. 도우미들의
// 서명 ID 는 모두 같거나(VS Code·Antigravity) 버전마다 어긋나서(Cursor) 팀과 앱 묶음 위치로 가르고, 그 앱으로
// 알린다. 같은 팀이 서명한 다른 앱, 묶음 밖으로 옮긴 것, 다른 팀의 서명은 그 앱이 아니다.
func TestEditorApps(t *testing.T) {
	const (
		microsoft = "UBF8T346G9"
		google    = "EQHXZ8M8AV"
		cursor    = "VDXQ22DGB9"
	)
	for _, tc := range []struct {
		name, team, path, id string
	}{
		{"VS Code extension host", microsoft, "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)", "com.microsoft.VSCode"},
		{"VS Code Insiders", microsoft, "/Users/u/Applications/Visual Studio Code - Insiders.app/Contents/Frameworks/Code - Insiders Helper (Plugin).app/Contents/MacOS/Code - Insiders Helper (Plugin)", "com.microsoft.VSCodeInsiders"},
		{"Antigravity agent server", google, "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm", "com.google.antigravity"},
		{"Antigravity extension host", google, "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Plugin).app/Contents/MacOS/Antigravity Helper (Plugin)", "com.google.antigravity"},
		{"Cursor helper with a stale identifier", cursor, "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)", "com.todesktop.230313mzl4w4u92"},
		{"another Google app", google, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ""},
		{"another Microsoft app", microsoft, "/Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word", ""},
		{"VS Code helper moved out of the bundle", microsoft, "/tmp/Code Helper (Plugin)", ""},
		{"a bundle that only looks alike", microsoft, "/Applications/My Visual Studio Code.app/Contents/MacOS/Electron", ""},
		{"another team's program in the bundle", "ABCDE12345", "/Applications/Cursor.app/Contents/Resources/app/bin/tool", ""},
	} {
		id, ok := editorApp(tc.team, tc.path)
		if ok != (tc.id != "") || id != tc.id {
			t.Errorf("%s: got %q %v, want %q", tc.name, id, ok, tc.id)
		}
	}

	// describe 는 그 앱으로 알리고, 제품 위치로 본다.
	f := claudeChain()
	f.signers[helperPID] = signer{microsoft, "com.microsoft.VSCode.helper"}
	f.paths[helperPID] = "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)"
	got, err := f.table(true).describe(bridgePID, f.procs[bridgePID].version)
	if err != nil {
		t.Fatal(err)
	}
	want := peer{Team: microsoft, ID: "com.microsoft.VSCode", Path: f.paths[helperPID], ProductPath: true, PID: bridgePID}
	if *got != want {
		t.Errorf("got %+v, want %+v", *got, want)
	}
}

func TestIdentifyUnsupported(t *testing.T) {
	if runtime.GOOS == "darwin" || runtime.GOOS == "linux" {
		t.Skip("macOS and Linux identify peers")
	}
	if code := run([]string{"--identify", "dev"}); code != 1 {
		t.Errorf("exit %d", code)
	}
}
