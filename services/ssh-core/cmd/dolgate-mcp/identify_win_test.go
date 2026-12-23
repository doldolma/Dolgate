package main

import (
	"errors"
	"testing"
)

// fakeWindows is a process table: pid → process, path and publisher.
type fakeWindows struct {
	processes  map[uint32]winProcess
	paths      map[uint32]string
	publishers map[string]string
	otherUser  map[uint32]bool
	client     uint32
	// after runs once, after the first read of the parent's executable.
	after func(*fakeWindows)
}

const bridgeExe = `C:\Users\me\AppData\Local\Programs\dolgate\resources\bin\dolgate-mcp.exe`

func newFakeWindows(parentExe string) *fakeWindows {
	return &fakeWindows{
		processes: map[uint32]winProcess{
			10: {pid: 10, ppid: 20, created: 200},
			20: {pid: 20, ppid: 1, created: 100},
		},
		paths:      map[uint32]string{10: bridgeExe, 20: parentExe},
		publishers: map[string]string{},
		otherUser:  map[uint32]bool{},
		client:     10,
	}
}

func (f *fakeWindows) system() winSystem {
	return winSystem{
		client: func() (uint32, error) { return f.client, nil },
		self:   func() (string, error) { return bridgeExe, nil },
		process: func(pid uint32) (winProcess, error) {
			p, ok := f.processes[pid]
			if !ok {
				return winProcess{}, errors.New("gone")
			}
			return p, nil
		},
		path: func(pid uint32) (string, error) {
			p, ok := f.paths[pid]
			if !ok {
				return "", errors.New("gone")
			}
			if pid != f.client && f.after != nil {
				after := f.after
				f.after = nil
				defer after(f)
			}
			return p, nil
		},
		sameUser: func(pid uint32) bool { return !f.otherUser[pid] },
		signer: func(path string) (string, bool) {
			name, ok := f.publishers[path]
			return name, ok
		},
	}
}

func TestWindowsIdentifySignedProducts(t *testing.T) {
	for _, tc := range []struct {
		exe, publisher, id string
		product            bool
	}{
		{`C:\Users\me\AppData\Local\AnthropicClaude\app-1.2.3\claude.exe`, "Anthropic, PBC", claudeDesktop, true},
		{`C:\Users\me\.local\bin\claude.exe`, "Anthropic, PBC", claudeCode, true},
		// Where the packaged apps and the copies they keep really run from.
		{`C:\Program Files\WindowsApps\Claude_19.56994.1.0_x64__pzs8sxrjxfjjc\app\claude.exe`, "Anthropic, PBC", claudeDesktop, true},
		{`C:\Users\me\AppData\Roaming\Claude\claude-code\2.1.355\3a052a0fad0a\claude.exe`, "Anthropic, PBC", claudeCode, true},
		{`C:\Users\me\AppData\Local\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude-code\2.1.355\3a052a0fad0a\claude.exe`, "Anthropic, PBC", claudeCode, true},
		{`C:\Program Files\WindowsApps\OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0\app\resources\codex.exe`, "OpenAI OpCo, LLC", "codex", true},
		{`C:\Users\me\AppData\Local\OpenAI\Codex\bin\9e1da79431da526b\codex.exe`, "OpenAI OpCo, LLC", "codex", true},
		// The folder alone is not enough: another publisher's file in it is not the product.
		{`C:\Users\me\AppData\Local\OpenAI\Codex\bin\codex.exe`, "Someone Else", "codex.exe", false},
		{`C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe`, "Microsoft Corporation", "com.microsoft.VSCode", true},
		{`C:\Users\me\AppData\Local\Programs\cursor\Cursor.exe`, "Anysphere, Inc.", "com.todesktop.230313mzl4w4u92", true},
		// The same signed file copied elsewhere keeps the product's id but is not the product.
		{`C:\Users\me\Downloads\claude.exe`, "Anthropic, PBC", claudeDesktop, false},
		// Another publisher's claude.exe is just a file with that name.
		{`C:\tools\claude.exe`, "Someone Else", "claude.exe", false},
		{`C:\tools\Thing.exe`, "Some/Publisher", "thing.exe", false},
	} {
		f := newFakeWindows(tc.exe)
		f.publishers[tc.exe] = tc.publisher
		got, err := f.system().identify()
		if err != nil {
			t.Fatalf("%s: %v", tc.exe, err)
		}
		want := peer{Team: windowsTeam(tc.publisher), ID: tc.id, Path: tc.exe, ProductPath: tc.product, PID: 10}
		if *got != want {
			t.Errorf("%s: got %+v, want %+v", tc.exe, *got, want)
		}
	}
	if windowsTeam("Some/Publisher") != "win:Some Publisher" {
		t.Error("a slash in the publisher would split the key")
	}
}

func TestWindowsIdentifyUnsignedByPath(t *testing.T) {
	exe := `C:\Users\me\AppData\Roaming\nvm\v22.11.0\node.exe`
	got, err := newFakeWindows(exe).system().identify()
	if err != nil {
		t.Fatal(err)
	}
	want := peer{Team: unsignedTeam, ID: `C:\Users\me\AppData\Roaming\nvm\*\node.exe`, Path: exe, PID: 10}
	if *got != want {
		t.Errorf("got %+v, want %+v", *got, want)
	}
	if id := windowsApprovalID(`C:\Windows\System32\cmd.exe`); id != `C:\Windows\System32\cmd.exe` {
		t.Errorf("cmd.exe: %s", id)
	}
}

func TestWindowsIdentifyRefusals(t *testing.T) {
	parent := `C:\Users\me\.local\bin\claude.exe`
	for name, change := range map[string]func(*fakeWindows){
		"no client":       func(f *fakeWindows) { f.client = 0 },
		"other user":      func(f *fakeWindows) { f.otherUser[10] = true },
		"not the bridge":  func(f *fakeWindows) { f.paths[10] = `C:\evil\dolgate-mcp.exe` },
		"bridge gone":     func(f *fakeWindows) { delete(f.processes, 10) },
		"no parent":       func(f *fakeWindows) { f.processes[10] = winProcess{pid: 10, created: 200} },
		"parent gone":     func(f *fakeWindows) { delete(f.processes, 20) },
		"pid reused":      func(f *fakeWindows) { f.processes[20] = winProcess{pid: 20, ppid: 1, created: 300} },
		"parent exe gone": func(f *fakeWindows) { delete(f.paths, 20) },
		// The parent exits and a newer process gets its pid while the check runs.
		"parent replaced": func(f *fakeWindows) {
			f.after = func(f *fakeWindows) { f.processes[20] = winProcess{pid: 20, ppid: 1, created: 150} }
		},
		"parent runs another program": func(f *fakeWindows) {
			f.after = func(f *fakeWindows) { f.paths[20] = `C:\other.exe` }
		},
		"bridge exits": func(f *fakeWindows) {
			f.after = func(f *fakeWindows) { delete(f.processes, 10) }
		},
	} {
		f := newFakeWindows(parent)
		f.publishers[parent] = "Anthropic, PBC"
		change(f)
		if got, err := f.system().identify(); err == nil {
			t.Errorf("%s: identified %+v", name, *got)
		}
	}
	// The bridge's own path may differ in case only.
	f := newFakeWindows(parent)
	f.paths[10] = `c:\users\me\appdata\local\programs\dolgate\resources\bin\DOLGATE-MCP.EXE`
	if _, err := f.system().identify(); err != nil {
		t.Errorf("case: %v", err)
	}
}

func TestDolgateExeWindows(t *testing.T) {
	if got := dolgateExeWindows(bridgeExe); got != `C:\Users\me\AppData\Local\Programs\dolgate\dolgate.exe` {
		t.Errorf("got %s", got)
	}
}
