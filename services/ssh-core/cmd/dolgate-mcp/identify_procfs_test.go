package main

import (
	"errors"
	"io/fs"
	"strconv"
	"testing"
)

func TestPathSafeHash(t *testing.T) {
	// Folder names npm 11 gave these packages when it replaced them
	// (@npmcli/arborist retirePath), and values its pathSafeHash returns.
	for folder, hash := range map[string]string{
		"/usr/local/lib/node_modules/@openai/codex":                                                              "vdnmINeK",
		"/usr/local/lib/node_modules/@anthropic-ai/claude-code":                                                  "1devilah",
		"/home/ubuntu/.npm-global/lib/node_modules/@anthropic-ai/claude-code":                                    "IVk0osNH",
		"/home/ubuntu/.nvm/versions/node/v26.15.1/lib/node_modules/@openai/codex":                                "pwrcDRcj",
		"/usr/lib/node_modules/corepack":                                                                         "Ly9MGgoL",
		"/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64":                         "HLcGEIEs",
		"/usr/local/lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-linux-x64": "mN1325NJ",
	} {
		if got := pathSafeHash(folder); got != hash {
			t.Errorf("%s: %s, want %s", folder, got, hash)
		}
	}
}

func TestNormalizeExe(t *testing.T) {
	const claudeNpm = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
	const codexNpm = "/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
	for raw, want := range map[string]string{
		"/home/u/.local/share/claude/versions/2.1.353":           "/home/u/.local/share/claude/versions/2.1.353",
		"/home/u/.local/share/claude/versions/2.1.350 (deleted)": "/home/u/.local/share/claude/versions/2.1.350",
		"/usr/bin/a (deleted) (deleted)":                         "/usr/bin/a (deleted)",
		"/usr/bin/(deleted)":                                     "/usr/bin/(deleted)",
		// npm moved the package aside while it ran, and then deleted it.
		"/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe (deleted)":                                            claudeNpm,
		"/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe":                                                      claudeNpm,
		"/usr/local/lib/node_modules/@openai/.codex-vdnmINeK/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex": codexNpm,
		// Only the package inside was replaced.
		"/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/.codex-linux-x64-HLcGEIEs/vendor/x86_64-unknown-linux-musl/bin/codex": codexNpm,
		// Both, the inner one first: its hash is of the outer one's own path.
		"/usr/local/lib/node_modules/@openai/.codex-vdnmINeK/node_modules/@openai/.codex-linux-x64-HLcGEIEs/vendor/x86_64-unknown-linux-musl/bin/codex": codexNpm,
		"/usr/lib/node_modules/.corepack-Ly9MGgoL/dist/corepack.js":                                                                                     "/usr/lib/node_modules/corepack/dist/corepack.js",
		// A hash that is not the folder's own stays, as does anything not
		// right inside node_modules or a scope.
		"/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilaX/bin/claude.exe": "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilaX/bin/claude.exe",
		"/opt/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe":       "/opt/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe",
		"/usr/local/lib/@anthropic-ai/.claude-code-1devilah/bin/claude.exe":              "/usr/local/lib/@anthropic-ai/.claude-code-1devilah/bin/claude.exe",
		"/usr/local/lib/node_modules/x/.claude-code-1devilah/claude":                     "/usr/local/lib/node_modules/x/.claude-code-1devilah/claude",
		"/usr/lib/node_modules/.bin/tool":                                                "/usr/lib/node_modules/.bin/tool",
		"/usr/lib/node_modules/.-Ly9MGgoL/tool":                                          "/usr/lib/node_modules/.-Ly9MGgoL/tool",
		"/usr/lib/node_modules/.corepack-Ly9MGgo/tool":                                   "/usr/lib/node_modules/.corepack-Ly9MGgo/tool",
		"/usr/lib/node_modules/.corepack-Ly9MGgoL.x/tool":                                "/usr/lib/node_modules/.corepack-Ly9MGgoL.x/tool",
	} {
		if got := normalizeExe(raw); got != want {
			t.Errorf("%s:\n got %s\nwant %s", raw, got, want)
		}
	}
	// No package name starts with '.', so a folder never turns into ".",
	// ".." or a hidden one, even with the hash of that name.
	for _, dir := range []string{"/a/node_modules", "/a/node_modules/@s"} {
		for _, name := range []string{".", "..", ".x"} {
			raw := dir + "/." + name + "-" + pathSafeHash(dir+"/"+name) + "/tool"
			if got := normalizeExe(raw); got != raw {
				t.Errorf("%s: %s", raw, got)
			}
		}
		raw := dir + "/._x-" + pathSafeHash(dir+"/_x") + "/tool"
		if got, want := normalizeExe(raw), dir+"/_x/tool"; got != want {
			t.Errorf("%s: %s, want %s", raw, got, want)
		}
	}
}

func TestApprovalID(t *testing.T) {
	for exe, want := range map[string]string{
		"/home/u/.local/share/claude/versions/2.1.353":                                                   "/home/u/.local/share/claude/versions/*",
		"/data/claude/versions/2.1.353":                                                                  "/data/claude/versions/*",
		"/home/u/.codex/packages/standalone/releases/0.179.0-aarch64-unknown-linux-musl/bin/codex":       "/home/u/.codex/packages/standalone/releases/*/bin/codex",
		"/home/u/.codex/packages/app-server-daemon/releases/0.179.0-x86_64-unknown-linux-musl/bin/codex": "/home/u/.codex/packages/app-server-daemon/releases/*/bin/codex",
		// npm keeps one path across versions; the Node version of nvm stays.
		"/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe":                                                                                  "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
		"/home/u/.nvm/versions/node/v26.15.1/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe":                                                         "/home/u/.nvm/versions/node/v26.15.1/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
		"/home/u/.nvm/versions/node/v26.15.1/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex": "/home/u/.nvm/versions/node/v26.15.1/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex",
		"/home/u/.nvm/versions/node/v26.15.1/bin/node":                                                                                                          "/home/u/.nvm/versions/node/v26.15.1/bin/node",
		// Only those exact places.
		"/home/u/.local/share/claude/versions/2.1.353/claude":             "/home/u/.local/share/claude/versions/2.1.353/claude",
		"/home/u/claude/versions":                                         "/home/u/claude/versions",
		"/home/u/notclaude/versions/2":                                    "/home/u/notclaude/versions/2",
		"/home/u/.codex/packages/standalone/releases/0.179.0/bin/codex-x": "/home/u/.codex/packages/standalone/releases/0.179.0/bin/codex-x",
		"/home/u/.codex/packages/other/releases/0.179.0/bin/codex":        "/home/u/.codex/packages/other/releases/0.179.0/bin/codex",
		"/home/u/.codex/standalone/releases/0.179.0/bin/codex":            "/home/u/.codex/standalone/releases/0.179.0/bin/codex",
		"/home/u/.codex/packages/standalone/releases/0.179.0/x/bin/codex": "/home/u/.codex/packages/standalone/releases/0.179.0/x/bin/codex",
		"/usr/bin/dash": "/usr/bin/dash",
	} {
		if got := approvalID(exe); got != want {
			t.Errorf("%s:\n got %s\nwant %s", exe, got, want)
		}
	}
}

func TestOthersCanWrite(t *testing.T) {
	const me = 1000
	for _, tc := range []struct {
		info     fileInfo
		folder   bool
		writable bool
	}{
		{fileInfo{me, 0o100755, 0}, false, false},
		{fileInfo{0, 0o100755, 0}, false, false},
		{fileInfo{1001, 0o100755, 0}, false, true},
		{fileInfo{me, 0o100775, 0}, false, true},
		{fileInfo{me, 0o100757, 0}, false, true},
		{fileInfo{me, 0o101777, 0}, false, true}, // sticky means nothing for a file
		{fileInfo{me, 0o40755, 0}, true, false},
		{fileInfo{0, 0o40755, 0}, true, false},
		{fileInfo{1001, 0o40755, 0}, true, true},
		{fileInfo{me, 0o40775, 0}, true, true},
		{fileInfo{0, 0o40777, 0}, true, true},
		{fileInfo{0, 0o41777, 0}, true, false}, // /tmp
		{fileInfo{1001, 0o41777, 0}, true, true},
	} {
		if got := othersCanWrite(tc.info, tc.folder, me, nil); got != tc.writable {
			t.Errorf("uid %d mode %o folder %v: %v", tc.info.uid, tc.info.mode, tc.folder, got)
		}
	}
	if !othersCanWrite(fileInfo{1000, 0o100755, 0}, false, 0, nil) {
		t.Error("as root, a file of another user")
	}
}

func TestOthersCanWriteOwnGroup(t *testing.T) {
	const me = 1000
	private := func(gid uint32) bool { return gid == me }
	for _, tc := range []struct {
		info     fileInfo
		folder   bool
		writable bool
	}{
		{fileInfo{me, 0o100775, me}, false, false},
		{fileInfo{me, 0o40775, me}, true, false},
		{fileInfo{0, 0o40775, me}, true, false},
		{fileInfo{me, 0o100775, 100}, false, true},
		{fileInfo{me, 0o100777, me}, false, true},
		{fileInfo{me, 0o40777, me}, true, true},
		{fileInfo{me, 0o41777, me}, true, false},
		{fileInfo{1001, 0o100755, me}, false, true},
	} {
		if got := othersCanWrite(tc.info, tc.folder, me, private); got != tc.writable {
			t.Errorf("uid %d gid %d mode %o folder %v: %v", tc.info.uid, tc.info.gid, tc.info.mode, tc.folder, got)
		}
	}
}

func TestPrivateGroupIn(t *testing.T) {
	const passwd = "root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\nbad line\n"
	const group = "root:x:0:\nusers:x:100:ubuntu,other\nubuntu:x:1000:\nsudo:x:27:ubuntu\n"
	for _, tc := range []struct {
		name          string
		gid, egid     uint32
		passwd, group string
		private       bool
	}{
		{"the user's own group", 1000, 1000, passwd, group, true},
		{"listed with the user as member", 1000, 1000, passwd, "ubuntu:x:1000:ubuntu\n", true},
		{"not the primary group", 100, 1000, passwd, group, false},
		{"another member", 1000, 1000, passwd, "ubuntu:x:1000:other\n", false},
		{"another account's primary group too", 1000, 1000, passwd + "other:x:1001:1000::/home/other:/bin/sh\n", group, false},
		{"group not in /etc/group", 1000, 1000, passwd, "root:x:0:\n", false},
		{"user not in /etc/passwd", 1000, 1000, "root:x:0:0:root:/root:/bin/bash\n", group, false},
		{"empty files", 1000, 1000, "", "", false},
	} {
		if got := privateGroupIn(tc.gid, 1000, tc.egid, []byte(tc.passwd), []byte(tc.group)); got != tc.private {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
}

func TestApprovalFolder(t *testing.T) {
	for exe, want := range map[string]string{
		"/home/u/.local/share/claude/versions/2.1.350":                                             "/home/u/.local/share/claude/versions",
		"/home/u/.codex/packages/standalone/releases/0.179.0-aarch64-unknown-linux-musl/bin/codex": "/home/u/.codex/packages/standalone/releases",
		"/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe":                     "",
		"/usr/bin/dash": "",
	} {
		got, ok := approvalFolder(exe)
		if got != want || ok != (want != "") {
			t.Errorf("%s: %q %v", exe, got, ok)
		}
	}
}

func TestServiceManager(t *testing.T) {
	for exe, want := range map[string]bool{
		"/usr/lib/systemd/systemd": true, "/sbin/init": true, "/usr/bin/tini": true,
		"/usr/bin/systemd-run": false, "/home/u/.local/share/claude/versions/2.1.350": false, "/usr/bin/dash": false,
	} {
		if serviceManager(exe) != want {
			t.Errorf("%s: %v", exe, !want)
		}
	}
}

func TestParseStat(t *testing.T) {
	// Fields 5 to 21, the start time (22) and some after it.
	tail := " 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 4242 1 2 3\n"
	for line, want := range map[string]procStat{
		"300 (claude) S 120" + tail:                                       {ppid: 120, start: 4242},
		"300 (a) (b) S 7" + tail:                                          {ppid: 7, start: 4242},
		"300 (x) R 9 y) S 120" + tail:                                     {ppid: 120, start: 4242},
		"300 ()) S 0" + tail:                                              {ppid: 0, start: 4242},
		"300 (Web Content) D 120" + tail:                                  {ppid: 120, start: 4242},
		"300 (tab\tand\nnewline) I 120" + tail:                            {ppid: 120, start: 4242},
		"300 (claude) S 120 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 99": {ppid: 120, start: 99},
	} {
		got, err := parseStat([]byte(line))
		if err != nil || got != want {
			t.Errorf("%q: %+v %v", line, got, err)
		}
	}
	for line, want := range map[string]error{
		"300 (claude) Z 120" + tail:                                       errExited,
		"300 (claude) X 120" + tail:                                       errExited,
		"300 (claude) x 120" + tail:                                       errExited,
		"300 (claude S 120" + tail:                                        errBadStat,
		"300 (claude) S 120 1 2 3":                                        errBadStat,
		"300 (claude) S abc" + tail:                                       errBadStat,
		"300 (claude) S 120 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 -1": errBadStat,
		"300 (claude) S 120 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17":    errBadStat,
		"": errBadStat,
	} {
		if got, err := parseStat([]byte(line)); err != want {
			t.Errorf("%q: %+v %v, want %v", line, got, err, want)
		}
	}
}

func TestDolgateExe(t *testing.T) {
	for bridge, want := range map[string]string{
		"/opt/Dolgate/resources/bin/dolgate-mcp":                                       "/opt/Dolgate/dolgate",
		"/home/u/dolgate/apps/desktop/out/dolgate-linux-x64/resources/bin/dolgate-mcp": "/home/u/dolgate/apps/desktop/out/dolgate-linux-x64/dolgate",
		"/dolgate-mcp": "/dolgate",
	} {
		if got := dolgateExe(bridge); got != want {
			t.Errorf("%s: %s, want %s", bridge, got, want)
		}
	}
}

func TestPeerJSON(t *testing.T) {
	// macOS prints the fields it always printed; Linux adds ppid and
	// writable.
	mac := peer{Team: claudeTeam, ID: claudeCode, Path: "/Users/u/.local/bin/claude", ProductPath: true, PID: 7}
	if got := string(encodeLine(&mac)); got != `{"team":"Q6L2SF6YDW","id":"com.anthropic.claude-code","path":"/Users/u/.local/bin/claude","productPath":true,"pid":7}`+"\n" {
		t.Errorf("macOS: %s", got)
	}
	writable := false
	linux := peer{Team: linuxTeam, ID: "/a/claude/versions/*", Path: "/a/claude/versions/2", PID: 7, PPID: 5, Writable: &writable}
	if got := string(encodeLine(&linux)); got != `{"team":"linux","id":"/a/claude/versions/*","path":"/a/claude/versions/2","productPath":false,"pid":7,"ppid":5,"writable":false}`+"\n" {
		t.Errorf("Linux: %s", got)
	}
}

func TestErrText(t *testing.T) {
	if got := errText(&fs.PathError{Op: "readlink", Path: "/proc/1/exe", Err: fs.ErrPermission}); got != "permission denied" {
		t.Errorf("path error: %q", got)
	}
	if got := errText(errors.New("no such process")); got != "no such process" {
		t.Errorf("plain error: %q", got)
	}
}

const (
	linuxSelfPID, linuxBridgePID, linuxParentPID = 100, 200, 300
	linuxUID                                     = 1000
	linuxBridge                                  = "/opt/Dolgate/resources/bin/dolgate-mcp"
	linuxClaude                                  = "/home/u/.local/share/claude/versions/2.1.353"
)

// fakeProc is a process of fakeLinux. gen tells apart the processes that
// had the same pid: a pidfd stays with the generation it was opened for.
type fakeProc struct {
	ppid    int
	start   uint64
	exe     string
	exeErr  error
	info    fileInfo
	infoErr error
	zombie  bool
	gen     int
}

// fakeLinux is a process table for procfs.identify. change, when set, runs
// before the n-th read of a kind ("stat", "exe", ...) for a pid and can alter
// the table, for processes that change while they are checked.
type fakeLinux struct {
	procs   map[int]*fakeProc
	dirs    map[string]fileInfo
	peerPID int
	peerUID uint32
	peerErr error
	// peerGen is the process that connected, which SO_PEERPIDFD pins even
	// when its pid went to another process since.
	peerGen  int
	noPeerFD bool            // SO_PEERPIDFD is unknown (before Linux 6.5)
	noPidfd  bool            // pidfd_open is ENOSYS (before Linux 5.3)
	private  map[uint32]bool // groups that have only the user
	change   func(f *fakeLinux, kind string, pid, n int)
	reads    map[string]int
	open     int // pidfds not closed
}

type fakePidfd struct {
	f        *fakeLinux
	pid, gen int
}

func (p fakePidfd) exited() bool {
	proc := p.f.procs[p.pid]
	return proc == nil || proc.gen != p.gen || proc.zombie
}

func (p fakePidfd) close() { p.f.open-- }

var errNoProcess = &fs.PathError{Op: "open", Path: "/proc/x", Err: fs.ErrNotExist}

func (f *fakeLinux) read(kind string, pid int) *fakeProc {
	key := kind + " " + strconv.Itoa(pid)
	f.reads[key]++
	if f.change != nil {
		f.change(f, kind, pid, f.reads[key])
	}
	return f.procs[pid]
}

func (f *fakeLinux) pin(pid int) (pidfd, error) {
	proc := f.read("pin", pid)
	if f.noPidfd {
		return nil, errNoPidfd
	}
	if proc == nil {
		return nil, errors.New("no such process")
	}
	f.open++
	return fakePidfd{f, pid, proc.gen}, nil
}

func (f *fakeLinux) table() procfs {
	f.reads = map[string]int{}
	return procfs{
		euid: linuxUID,
		self: linuxSelfPID,
		peer: func(int) (int, uint32, error) { return f.peerPID, f.peerUID, f.peerErr },
		pinPeer: func(_, pid int) (pidfd, error) {
			if f.noPeerFD {
				return f.pin(pid)
			}
			if proc := f.read("pin", pid); proc == nil || proc.gen != f.peerGen {
				return nil, errors.New("invalid argument") // reaped
			}
			f.open++
			return fakePidfd{f, pid, f.peerGen}, nil
		},
		pin: f.pin,
		stat: func(pid int) (procStat, error) {
			proc := f.read("stat", pid)
			switch {
			case proc == nil:
				return procStat{}, errNoProcess
			case proc.zombie:
				return procStat{}, errExited
			}
			return procStat{ppid: proc.ppid, start: proc.start}, nil
		},
		exe: func(pid int) (string, error) {
			proc := f.read("exe", pid)
			switch {
			case proc == nil, proc != nil && proc.zombie:
				return "", errNoProcess
			case proc.exeErr != nil:
				return "", proc.exeErr
			}
			return proc.exe, nil
		},
		exeInfo: func(pid int) (fileInfo, error) {
			proc := f.read("info", pid)
			switch {
			case proc == nil:
				return fileInfo{}, errNoProcess
			case proc.infoErr != nil:
				return fileInfo{}, proc.infoErr
			}
			return proc.info, nil
		},
		dirInfo: func(dir string) (fileInfo, error) {
			info, ok := f.dirs[dir]
			if !ok {
				return fileInfo{}, &fs.PathError{Op: "stat", Path: dir, Err: fs.ErrNotExist}
			}
			return info, nil
		},
		privateGroup: func(gid uint32) bool { return f.private[gid] },
	}
}

// replace gives pid to a new process.
func (f *fakeLinux) replace(pid int, edit func(p *fakeProc)) {
	next := *f.procs[pid]
	next.gen++
	edit(&next)
	f.procs[pid] = &next
}

// linuxClaudeCode is Claude Code, installed by its installer, starting a
// bridge: the parent started before the bridge, and both run as the user.
func linuxClaudeCode() *fakeLinux {
	return &fakeLinux{
		procs: map[int]*fakeProc{
			linuxSelfPID:   {ppid: 50, start: 900, exe: linuxBridge},
			linuxBridgePID: {ppid: linuxParentPID, start: 500, exe: linuxBridge},
			linuxParentPID: {ppid: 40, start: 400, exe: linuxClaude, info: fileInfo{linuxUID, 0o100755, 0}},
		},
		dirs: map[string]fileInfo{
			"/home/u/.local/share/claude/versions": {linuxUID, 0o40755, 0},
			"/usr/bin":                             {0, 0o40755, 0},
			"/tmp":                                 {0, 0o41777, 0},
		},
		peerPID: linuxBridgePID,
		peerUID: linuxUID,
	}
}

func TestIdentifyLinux(t *testing.T) {
	parent := func(edit func(p *fakeProc)) func(f *fakeLinux) {
		return func(f *fakeLinux) { edit(f.procs[linuxParentPID]) }
	}
	bridge := func(edit func(p *fakeProc)) func(f *fakeLinux) {
		return func(f *fakeLinux) { edit(f.procs[linuxBridgePID]) }
	}
	// changeOn alters the table right before the n-th read of a kind for pid.
	changeOn := func(kind string, pid, n int, edit func(f *fakeLinux)) func(f *fakeLinux) {
		return func(f *fakeLinux) {
			f.change = func(f *fakeLinux, got string, gotPID, read int) {
				if got == kind && gotPID == pid && read == n {
					edit(f)
				}
			}
		}
	}
	all := func(modify ...func(f *fakeLinux)) func(f *fakeLinux) {
		return func(f *fakeLinux) {
			for _, m := range modify {
				m(f)
			}
		}
	}
	const npmClaude = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
	const npmCodex = "/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex"
	const standalone = "/home/u/.codex/packages/standalone/releases/0.179.0-aarch64-unknown-linux-musl/bin/codex"
	const nvmCodex = "/home/u/.nvm/versions/node/v26.15.1/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex"
	rootOwned := fileInfo{0, 0o100755, 0}
	for _, tc := range []struct {
		name     string
		modify   func(f *fakeLinux)
		fails    string // the reason, or "" for a program identified as below
		path, id string // default: Claude Code
		writable bool
	}{
		{name: "Claude Code"},
		{name: "Claude Code updated while it runs", modify: parent(func(p *fakeProc) { p.exe = "/home/u/.local/share/claude/versions/2.1.350 (deleted)" }),
			path: "/home/u/.local/share/claude/versions/2.1.350"},
		{name: "npm Claude Code replaced while it runs", modify: all(parent(func(p *fakeProc) {
			p.exe = "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe (deleted)"
			p.info = rootOwned
		}), func(f *fakeLinux) {
			f.dirs["/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin"] = fileInfo{0, 0o40755, 0}
		}), path: npmClaude, id: npmClaude},
		{name: "npm Claude Code in a folder that looks moved aside", modify: parent(func(p *fakeProc) {
			p.exe = "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilaX/bin/claude.exe"
			p.info = rootOwned
		}), path: "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilaX/bin/claude.exe",
			id: "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilaX/bin/claude.exe"},
		{name: "npm Codex updated while it runs", modify: parent(func(p *fakeProc) {
			p.exe = "/usr/local/lib/node_modules/@openai/.codex-vdnmINeK/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex (deleted)"
			p.info = rootOwned
		}), path: npmCodex, id: npmCodex},
		{name: "Codex", modify: parent(func(p *fakeProc) { p.exe = standalone }), path: standalone,
			id: "/home/u/.codex/packages/standalone/releases/*/bin/codex"},
		{name: "Codex daemon", modify: parent(func(p *fakeProc) {
			p.exe = "/home/u/.codex/packages/app-server-daemon/releases/0.179.0-aarch64-unknown-linux-musl/bin/codex"
		}), path: "/home/u/.codex/packages/app-server-daemon/releases/0.179.0-aarch64-unknown-linux-musl/bin/codex",
			id: "/home/u/.codex/packages/app-server-daemon/releases/*/bin/codex"},
		{name: "npm Codex under nvm", modify: parent(func(p *fakeProc) { p.exe = nvmCodex }), path: nvmCodex, id: nvmCodex},
		{name: "a shell", modify: parent(func(p *fakeProc) { p.exe = "/usr/bin/dash"; p.info = rootOwned }),
			path: "/usr/bin/dash", id: "/usr/bin/dash"},
		{name: "parent started in the bridge's tick", modify: parent(func(p *fakeProc) { p.start = 500 })},
		{name: "Dolgate updated while the bridge runs", modify: bridge(func(p *fakeProc) { p.exe = linuxBridge + " (deleted)" })},
		{name: "before Linux 6.5", modify: func(f *fakeLinux) { f.noPeerFD = true }},
		{name: "before Linux 5.3", modify: func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }},

		// Who else can change the program.
		{name: "group may write the program", modify: parent(func(p *fakeProc) { p.info.mode = 0o100775 }), writable: true},
		{name: "program of another user", modify: parent(func(p *fakeProc) { p.info.uid = 1001 }), writable: true},
		{name: "everyone may write the folder", modify: func(f *fakeLinux) {
			f.dirs["/home/u/.local/share/claude/versions"] = fileInfo{linuxUID, 0o40777, 0}
		}, writable: true},
		{name: "folder of another user", modify: func(f *fakeLinux) {
			f.dirs["/home/u/.local/share/claude/versions"] = fileInfo{1001, 0o40755, 0}
		}, writable: true},
		{name: "program in /tmp", modify: parent(func(p *fakeProc) { p.exe = "/tmp/claude" }), path: "/tmp/claude", id: "/tmp/claude"},
		// Ubuntu and Fedora give each user a group of its own and umask 002.
		{name: "only the user's own group may write", modify: all(parent(func(p *fakeProc) { p.info = fileInfo{linuxUID, 0o100775, linuxUID} }),
			func(f *fakeLinux) {
				f.dirs["/home/u/.local/share/claude/versions"] = fileInfo{linuxUID, 0o40775, linuxUID}
				f.private = map[uint32]bool{linuxUID: true}
			})},
		{name: "a shared group may write", modify: all(parent(func(p *fakeProc) { p.info = fileInfo{linuxUID, 0o100775, 100} }),
			func(f *fakeLinux) { f.private = map[uint32]bool{linuxUID: true} }), writable: true},
		{name: "everyone may write, own group or not", modify: all(parent(func(p *fakeProc) { p.info = fileInfo{linuxUID, 0o100777, linuxUID} }),
			func(f *fakeLinux) { f.private = map[uint32]bool{linuxUID: true} }), writable: true},
		// The approval of a Codex release covers every release folder.
		{name: "others may add a Codex release", modify: all(parent(func(p *fakeProc) { p.exe = standalone }), func(f *fakeLinux) {
			f.dirs["/home/u/.codex/packages/standalone/releases"] = fileInfo{linuxUID, 0o40777, 0}
		}), path: standalone, id: "/home/u/.codex/packages/standalone/releases/*/bin/codex", writable: true},
		{name: "only the user may add a Codex release", modify: all(parent(func(p *fakeProc) { p.exe = standalone }), func(f *fakeLinux) {
			f.dirs["/home/u/.codex/packages/standalone/releases"] = fileInfo{linuxUID, 0o40755, 0}
		}), path: standalone, id: "/home/u/.codex/packages/standalone/releases/*/bin/codex"},
		{name: "folder gone", modify: all(func(f *fakeLinux) { clear(f.dirs) })},
		{name: "folder moved aside and gone", modify: parent(func(p *fakeProc) {
			p.exe = "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe (deleted)"
			p.info = rootOwned
		}), path: npmClaude, id: npmClaude},
		{name: "moved-aside folder still there", modify: all(parent(func(p *fakeProc) {
			p.exe = "/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin/claude.exe"
			p.info = rootOwned
		}), func(f *fakeLinux) {
			f.dirs["/usr/local/lib/node_modules/@anthropic-ai/.claude-code-1devilah/bin"] = fileInfo{1001, 0o40755, 0}
			f.dirs["/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin"] = fileInfo{0, 0o40755, 0}
		}), path: npmClaude, id: npmClaude, writable: true},

		// Not a bridge started by a running program.
		{name: "not a socket", modify: func(f *fakeLinux) { f.peerErr = errors.New("socket operation on non-socket") }, fails: "no peer credentials"},
		{name: "peer in another pid namespace", modify: func(f *fakeLinux) { f.peerPID = 0 }, fails: "no peer credentials"},
		{name: "another user", modify: func(f *fakeLinux) { f.peerUID = 1001 }, fails: "peer uid mismatch"},
		{name: "root", modify: func(f *fakeLinux) { f.peerUID = 0 }, fails: "peer uid mismatch"},
		{name: "not the bridge", modify: bridge(func(p *fakeProc) { p.exe = "/usr/bin/nc" }), fails: "not the bridge"},
		{name: "bridge of another installation", modify: bridge(func(p *fakeProc) { p.exe = "/tmp/dolgate-mcp" }), fails: "not the bridge"},
		{name: "bridge unreadable", modify: bridge(func(p *fakeProc) {
			p.exeErr = &fs.PathError{Op: "readlink", Path: "/proc/200/exe", Err: fs.ErrPermission}
		}), fails: "not the bridge"},
		{name: "own executable unreadable", modify: func(f *fakeLinux) {
			f.procs[linuxSelfPID].exeErr = &fs.PathError{Op: "readlink", Path: "/proc/100/exe", Err: fs.ErrNotExist}
		}, fails: "own exe unreadable: file does not exist"},
		{name: "bridge already exited", modify: bridge(func(p *fakeProc) { p.zombie = true }), fails: "bridge exited"},
		{name: "orphaned bridge", modify: bridge(func(p *fakeProc) { p.ppid = 1 }), fails: "orphaned bridge"},
		// The client exited before the bridge read its parent: systemd --user
		// of the desktop session adopted it.
		{name: "adopted by systemd", modify: parent(func(p *fakeProc) { p.exe = "/usr/lib/systemd/systemd"; p.info = fileInfo{0, 0o100755, 0} }),
			fails: "bridge parent is a service manager (its client exited)"},
		{name: "adopted by a container init", modify: parent(func(p *fakeProc) { p.exe = "/usr/bin/tini"; p.info = fileInfo{0, 0o100755, 0} }),
			fails: "bridge parent is a service manager (its client exited)"},
		{name: "bridge of the kernel", modify: bridge(func(p *fakeProc) { p.ppid = 0 }), fails: "orphaned bridge"},
		{name: "parent unreadable", modify: parent(func(p *fakeProc) {
			p.exeErr = &fs.PathError{Op: "readlink", Path: "/proc/300/exe", Err: fs.ErrPermission}
		}), fails: "parent exe unreadable: permission denied"},
		{name: "parent's file unreadable", modify: parent(func(p *fakeProc) {
			p.infoErr = &fs.PathError{Op: "open", Path: "/proc/300/exe", Err: fs.ErrPermission}
		}), fails: "parent exe unreadable: permission denied"},
		{name: "parent unreadable before Linux 5.3", modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, parent(func(p *fakeProc) {
			p.exeErr = &fs.PathError{Op: "readlink", Path: "/proc/300/exe", Err: fs.ErrPermission}
		})), fails: "parent exe unreadable: permission denied"},
		{name: "parent gone", modify: func(f *fakeLinux) { delete(f.procs, linuxParentPID) }, fails: "parent changed during check"},
		{name: "parent gone before Linux 5.3", modify: func(f *fakeLinux) {
			f.noPeerFD, f.noPidfd = true, true
			delete(f.procs, linuxParentPID)
		}, fails: "parent changed during check"},
		{name: "parent exited, not reaped yet", modify: parent(func(p *fakeProc) { p.zombie = true }), fails: "parent changed during check"},
		// The parent exited and its pid went to a newer process.
		{name: "parent younger than the bridge", modify: parent(func(p *fakeProc) { p.start = 501 }), fails: "parent changed during check"},

		// Changes between the first and the last read.
		{name: "parent exits while checked", fails: "parent changed during check",
			modify: changeOn("stat", linuxParentPID, 2, func(f *fakeLinux) {
				f.procs[linuxParentPID].zombie = true
				f.procs[linuxBridgePID].ppid = 1
			})},
		{name: "parent exits while checked, not reaped and bridge not moved yet", fails: "parent changed during check",
			modify: changeOn("exe", linuxParentPID, 2, func(f *fakeLinux) { f.procs[linuxParentPID].zombie = true })},
		{name: "parent's pid reused while checked", fails: "parent changed during check",
			modify: changeOn("stat", linuxParentPID, 2, func(f *fakeLinux) {
				f.replace(linuxParentPID, func(p *fakeProc) { p.start = 520 })
				f.procs[linuxBridgePID].ppid = 1
			})},
		// A process cannot get the parent's pid while the bridge still has
		// it as its parent, so only a pidfd can see this one.
		{name: "parent replaced and the bridge kept", fails: "parent changed during check",
			modify: changeOn("info", linuxParentPID, 1, func(f *fakeLinux) {
				f.replace(linuxParentPID, func(*fakeProc) {})
			})},
		// Without pidfds the bridge, read last, still tells.
		{name: "parent exits while checked before Linux 5.3", fails: "parent changed during check",
			modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, changeOn("stat", linuxParentPID, 2, func(f *fakeLinux) {
				f.procs[linuxParentPID].zombie = true
				f.procs[linuxBridgePID].ppid = 1
			}))},
		{name: "parent's pid reused after its last read before Linux 5.3", fails: "parent changed during check",
			modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, changeOn("stat", linuxBridgePID, 2, func(f *fakeLinux) {
				f.replace(linuxParentPID, func(p *fakeProc) { p.start = 520 })
				f.procs[linuxBridgePID].ppid = 1
			}))},
		// A parent that exits takes the link to its executable with it: that
		// is a change, not a parent that this user may not read.
		{name: "parent exits before its exe is read", fails: "parent changed during check",
			modify: changeOn("exe", linuxParentPID, 1, func(f *fakeLinux) {
				delete(f.procs, linuxParentPID)
				f.procs[linuxBridgePID].ppid = 1
			})},
		{name: "parent exits before its exe is read, not reaped yet", fails: "parent changed during check",
			modify: changeOn("exe", linuxParentPID, 1, func(f *fakeLinux) { f.procs[linuxParentPID].zombie = true })},
		// An exiting parent lets go of its executable before it turns into a
		// zombie: /proc has no exe while stat and the pidfd do not tell yet.
		{name: "parent exiting, not a zombie yet", fails: "parent changed during check",
			modify: parent(func(p *fakeProc) {
				p.exeErr = &fs.PathError{Op: "readlink", Path: "/proc/300/exe", Err: fs.ErrNotExist}
			})},
		{name: "parent exiting before its file is opened", fails: "parent changed during check",
			modify: parent(func(p *fakeProc) {
				p.infoErr = &fs.PathError{Op: "open", Path: "/proc/300/exe", Err: fs.ErrNotExist}
			})},
		{name: "parent exits before its file is opened before Linux 5.3", fails: "parent changed during check",
			modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, changeOn("info", linuxParentPID, 1, func(f *fakeLinux) {
				delete(f.procs, linuxParentPID)
				f.procs[linuxBridgePID].ppid = 1
			}))},
		{name: "parent's pid reused before its file is opened before Linux 5.3", fails: "parent changed during check",
			modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, changeOn("info", linuxParentPID, 1, func(f *fakeLinux) {
				f.replace(linuxParentPID, func(p *fakeProc) {
					p.start = 520
					p.infoErr = &fs.PathError{Op: "open", Path: "/proc/300/exe", Err: fs.ErrPermission}
				})
				f.procs[linuxBridgePID].ppid = 1
			}))},
		{name: "parent runs another program while checked", fails: "parent changed during check",
			modify: changeOn("exe", linuxParentPID, 2, func(f *fakeLinux) { f.procs[linuxParentPID].exe = "/usr/bin/dash" })},
		{name: "bridge reparented while checked", fails: "parent changed during check",
			modify: changeOn("stat", linuxBridgePID, 2, func(f *fakeLinux) { f.procs[linuxBridgePID].ppid = 1 })},
		{name: "bridge exits while checked", fails: "bridge exited",
			modify: changeOn("exe", linuxParentPID, 2, func(f *fakeLinux) { f.procs[linuxBridgePID].zombie = true })},
		{name: "bridge's pid reused while checked", fails: "bridge exited",
			modify: changeOn("stat", linuxBridgePID, 2, func(f *fakeLinux) {
				f.replace(linuxBridgePID, func(p *fakeProc) { p.start = 501 })
			})},
		// Without pidfds only the start time tells.
		{name: "bridge's pid reused while checked before Linux 5.3", fails: "bridge exited",
			modify: all(func(f *fakeLinux) { f.noPeerFD, f.noPidfd = true, true }, changeOn("stat", linuxBridgePID, 2, func(f *fakeLinux) {
				f.replace(linuxBridgePID, func(p *fakeProc) { p.start = 501 })
			}))},
		{name: "bridge's pid reused in the same tick while checked", fails: "bridge exited",
			modify: changeOn("stat", linuxParentPID, 2, func(f *fakeLinux) {
				f.replace(linuxBridgePID, func(*fakeProc) {})
			})},
		// The process that connected exited, and another bridge got its pid
		// before the check: SO_PEERPIDFD pins the one that connected.
		{name: "bridge's pid reused before the check", fails: "bridge exited",
			modify: func(f *fakeLinux) { f.replace(linuxBridgePID, func(*fakeProc) {}) }},
		// Before Linux 6.5 the pid is all there is.
		{name: "bridge's pid reused before the check, before Linux 6.5",
			modify: func(f *fakeLinux) {
				f.noPeerFD = true
				f.replace(linuxBridgePID, func(*fakeProc) {})
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := linuxClaudeCode()
			if tc.modify != nil {
				tc.modify(f)
			}
			got, err := f.table().identify(3)
			if f.open != 0 {
				t.Errorf("%d pidfds left open", f.open)
			}
			if tc.fails != "" {
				if err == nil {
					t.Fatalf("identified %+v", *got)
				}
				if err.Error() != tc.fails {
					t.Errorf("reason %q, want %q", err, tc.fails)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			path, id := tc.path, tc.id
			if path == "" {
				path = linuxClaude
			}
			if id == "" {
				id = "/home/u/.local/share/claude/versions/*"
			}
			if got.Team != linuxTeam || got.ID != id || got.Path != path || got.ProductPath || got.PID != linuxBridgePID ||
				got.PPID != linuxParentPID || got.Writable == nil || *got.Writable != tc.writable {
				t.Errorf("got %+v (writable %v), want path %s id %s writable %v", *got, got.Writable != nil && *got.Writable, path, id, tc.writable)
			}
		})
	}
}
