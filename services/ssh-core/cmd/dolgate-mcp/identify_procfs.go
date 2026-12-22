package main

import (
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"strconv"
	"strings"
)

// linuxTeam is the team --identify prints on Linux. Linux has no code
// signatures, so programs are told apart by the path of their executable and
// never approved automatically: Dolgate asks once per program.
const linuxTeam = "linux"

// Reasons --identify gives on Linux, one line on stderr.
var (
	errNoPeer     = errors.New("no peer credentials")
	errPeerUID    = errors.New("peer uid mismatch")
	errNotBridge  = errors.New("not the bridge")
	errBridgeGone = errors.New("bridge exited")
	errOrphaned   = errors.New("orphaned bridge")
	errChanged    = errors.New("parent changed during check")
	errManager    = errors.New("bridge parent is a service manager (its client exited)")

	errNoPidfd = errors.New("pidfd unsupported")
	errExited  = errors.New("process exited")
	errBadStat = errors.New("unreadable stat")
)

// procfs reads running processes the way Linux shows them in /proc. Tests use
// a fake one, so the checks run on every OS.
type procfs struct {
	euid uint32 // this process's effective uid
	self int    // this process's pid
	// peer returns the pid and effective uid of the process that connected
	// the socket fd (SO_PEERCRED).
	peer func(fd int) (pid int, uid uint32, err error)
	// pinPeer pins the process that connected fd, whose pid is pid, and pin
	// a process by pid. Both return errNoPidfd where there are no pidfds.
	pinPeer func(fd, pid int) (pidfd, error)
	pin     func(pid int) (pidfd, error)
	stat    func(pid int) (procStat, error)
	exe     func(pid int) (string, error)   // the link /proc/<pid>/exe
	exeInfo func(pid int) (fileInfo, error) // the file that link points to
	dirInfo func(dir string) (fileInfo, error)
	// privateGroup reports whether a group has this user as its only
	// member; nil counts no group as private.
	privateGroup func(gid uint32) bool
}

// pidfd pins a process. Its pid can be reused once it exits, but a pidfd
// keeps pointing to the process it was opened for.
type pidfd interface {
	exited() bool
	close()
}

func exited(fd pidfd) bool { return fd != nil && fd.exited() }

func release(fd pidfd) {
	if fd != nil {
		fd.close()
	}
}

// procStat is what /proc/<pid>/stat tells about a process that does not
// change while it runs: its parent changes only when the parent exits.
type procStat struct {
	ppid  int
	start uint64 // clock ticks after boot
}

// fileInfo is the owner, mode and group (st_uid, st_mode, st_gid) of a file
// or folder.
type fileInfo struct {
	uid  uint32
	mode uint32
	gid  uint32
}

// identify reports the program that started the bridge connected on fd. Only
// the bridge's direct parent counts: Claude Code and Codex start MCP servers
// with no shell or runtime in between, while what started them (a shell, a
// terminal, node, PID 1) varies.
//
// Both processes are pinned by pidfd where the kernel has them, and read
// again at the end, so a parent that exits, gives its pid to another process
// or runs another program while it is checked fails the check. A program
// that forked the bridge and then ran exec of another one passes as that
// one: Linux keeps no record of it, which leaves code running as the same
// user out of reach, as on the other OSes.
func (p procfs) identify(fd int) (*peer, error) {
	pid, uid, err := p.peer(fd)
	if err != nil || pid <= 0 {
		return nil, errNoPeer
	}
	if uid != p.euid {
		return nil, errPeerUID
	}
	bridgeFD, err := p.pinPeer(fd, pid)
	if err != nil && !errors.Is(err, errNoPidfd) {
		return nil, errBridgeGone
	}
	defer release(bridgeFD)
	// The bridge runs the executable that this process runs. Either may have
	// been replaced since it started, by an update of Dolgate.
	own, err := p.exe(p.self)
	if err != nil {
		return nil, fmt.Errorf("own exe unreadable: %s", errText(err))
	}
	if exe, err := p.exe(pid); err != nil || trimDeleted(exe) != trimDeleted(own) {
		if exited(bridgeFD) {
			return nil, errBridgeGone
		}
		return nil, errNotBridge
	}
	bridge, err := p.stat(pid)
	if err != nil {
		return nil, errBridgeGone
	}
	if bridge.ppid <= 1 {
		return nil, errOrphaned
	}
	parentFD, err := p.pin(bridge.ppid)
	if err != nil && !errors.Is(err, errNoPidfd) {
		return nil, errChanged
	}
	defer release(parentFD)
	parent, err := p.stat(bridge.ppid)
	// Start times count 10 ms ticks, so a parent may share its child's tick.
	if err != nil || parent.start > bridge.start {
		return nil, errChanged
	}
	raw, err := p.exe(bridge.ppid)
	if err != nil {
		return nil, p.unreadable(err, bridge.ppid, parent, parentFD)
	}
	file, err := p.exeInfo(bridge.ppid)
	if err != nil {
		return nil, p.unreadable(err, bridge.ppid, parent, parentFD)
	}
	exePath := normalizeExe(raw)
	folder, hasFolder := p.folder(raw, exePath)
	// Read both again, the bridge last: a parent that exits leaves its
	// children to another process at once, so while the bridge still has
	// it, it is the process that every read of its pid found. A pidfd
	// that is still open on a running process says the same.
	parentAfter, parentErr := p.stat(bridge.ppid)
	rawAfter, exeErr := p.exe(bridge.ppid)
	bridgeAfter, bridgeErr := p.stat(pid)
	if bridgeErr != nil || bridgeAfter.start != bridge.start || exited(bridgeFD) {
		return nil, errBridgeGone
	}
	if bridgeAfter.ppid != bridge.ppid || parentErr != nil || parentAfter != parent || exeErr != nil || rawAfter != raw ||
		exited(parentFD) {
		return nil, errChanged
	}
	if serviceManager(exePath) {
		return nil, errManager
	}
	writable := othersCanWrite(file, false, p.euid, p.privateGroup) ||
		hasFolder && othersCanWrite(folder, true, p.euid, p.privateGroup)
	// An approval with "*" also covers every program put next to this one
	// later (another Codex release folder), so who may add one counts too.
	if dir, ok := approvalFolder(exePath); ok && !writable {
		if info, err := p.dirInfo(dir); err == nil {
			writable = othersCanWrite(info, true, p.euid, p.privateGroup)
		}
	}
	// The parent goes out too: the program that started the bridge may exit
	// after the bridge connected and before this check, and then the check
	// finds the subreaper the bridge went to (systemd --user in a desktop
	// session). The bridge names the parent it started with in its requests,
	// and Dolgate refuses them when the two differ.
	return &peer{Team: linuxTeam, ID: approvalID(exePath), Path: exePath, PID: pid, PPID: bridge.ppid, Writable: &writable}, nil
}

// unreadable says why the executable of the parent could not be read: the
// parent exited or gave its pid away since it was read as parent, or this
// user may not read it (a process of another user, or one that is not
// dumpable). A parent that is exiting has let go of its executable before
// it turns into a zombie, so /proc shows no executable (ENOENT) while its
// stat does not tell yet: that is a change too. Only kernel threads have no
// executable for good, and they do not start bridges.
func (p procfs) unreadable(err error, pid int, parent procStat, parentFD pidfd) error {
	if errors.Is(err, fs.ErrNotExist) {
		return errChanged
	}
	if now, statErr := p.stat(pid); statErr != nil || now != parent || exited(parentFD) {
		return errChanged
	}
	return fmt.Errorf("parent exe unreadable: %s", errText(err))
}

// folder reads the folder that holds the executable: the one it was started
// from or, once that is gone (npm removes the folder it moved a replaced
// package to), the one it is installed in now.
func (p procfs) folder(raw, exePath string) (fileInfo, bool) {
	for _, dir := range []string{path.Dir(trimDeleted(raw)), path.Dir(exePath)} {
		if info, err := p.dirInfo(dir); err == nil {
			return info, true
		}
	}
	return fileInfo{}, false
}

// othersCanWrite reports whether a user other than this one and root can
// change a file or folder: it belongs to such a user, or its group or
// everyone may write to it. A group that has only this user (the user's own
// group, which Ubuntu and Fedora pair with umask 002, so everything a user
// installs is group-writable) lets nobody else write. In a sticky folder
// such as /tmp others may add files but not rename or remove this user's.
func othersCanWrite(info fileInfo, folder bool, euid uint32, privateGroup func(gid uint32) bool) bool {
	const groupWrite, othersWrite, sticky = 0o020, 0o002, 0o1000
	if info.uid != 0 && info.uid != euid {
		return true
	}
	group := info.mode&groupWrite != 0 && (privateGroup == nil || !privateGroup(info.gid))
	if info.mode&othersWrite == 0 && !group {
		return false
	}
	return !folder || info.mode&sticky == 0
}

// serviceManagers adopt processes whose parent exited: init and systemd (in
// a desktop session also the user's own systemd --user) and the small inits
// of containers. A bridge whose client exited as soon as it started the
// bridge, before the bridge read its parent, lands there with the client's
// request, which would then pass for theirs. No MCP client runs as one of
// them, so a bridge they adopted is refused instead of being offered for
// approval.
var serviceManagers = map[string]bool{
	"systemd": true, "init": true, "upstart": true, "openrc-init": true, "runit": true, "runsv": true, "runsvdir": true,
	"s6-svscan": true, "s6-supervise": true, "tini": true, "docker-init": true, "dumb-init": true, "catatonit": true,
}

func serviceManager(exe string) bool {
	return serviceManagers[path.Base(exe)]
}

// approvalFolder is the folder that holds the element approvalID turns into
// "*", for the programs whose approval covers every version.
func approvalFolder(exe string) (string, bool) {
	elems := strings.Split(approvalID(exe), "/")
	for i, elem := range elems {
		if elem == "*" {
			return strings.Join(elems[:i], "/"), true
		}
	}
	return "", false
}

// privateGroupIn reports whether gid is the group of the user euid alone,
// going by /etc/passwd and /etc/group: it is the user's primary group (egid),
// no other account has it as its primary group and it lists no other member.
// A group these files do not show (a directory service) does not count.
func privateGroupIn(gid, euid, egid uint32, passwd, group []byte) bool {
	if gid != egid {
		return false
	}
	user := ""
	for _, line := range strings.Split(string(passwd), "\n") {
		f := strings.Split(line, ":")
		if len(f) < 4 {
			continue
		}
		uid, uidErr := strconv.ParseUint(f[2], 10, 32)
		primary, gidErr := strconv.ParseUint(f[3], 10, 32)
		if uidErr != nil || gidErr != nil {
			continue
		}
		switch {
		case uint32(uid) == euid:
			user = f[0]
		case uint32(primary) == gid:
			return false
		}
	}
	if user == "" {
		return false
	}
	for _, line := range strings.Split(string(group), "\n") {
		f := strings.Split(line, ":")
		if len(f) < 4 {
			continue
		}
		if id, err := strconv.ParseUint(f[2], 10, 32); err != nil || uint32(id) != gid {
			continue
		}
		for _, member := range strings.Split(f[3], ",") {
			if member = strings.TrimSpace(member); member != "" && member != user {
				return false
			}
		}
		return true
	}
	return false
}

// parseStat reads the parent pid (field 4) and the start time (field 22) of
// /proc/<pid>/stat. The command name before them is in parentheses and may
// hold any character, so fields count from its last ')'. A process that
// exited but was not reaped yet (a zombie) is not running.
func parseStat(data []byte) (procStat, error) {
	text := string(data)
	end := strings.LastIndexByte(text, ')')
	if end < 0 {
		return procStat{}, errBadStat
	}
	fields := strings.Fields(text[end+1:])
	if len(fields) < 20 {
		return procStat{}, errBadStat
	}
	switch fields[0] {
	case "Z", "X", "x":
		return procStat{}, errExited
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return procStat{}, errBadStat
	}
	start, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil {
		return procStat{}, errBadStat
	}
	return procStat{ppid: ppid, start: start}, nil
}

// trimDeleted removes what the kernel adds to the path of an executable
// that was deleted or replaced while it runs.
func trimDeleted(exe string) string {
	return strings.TrimSuffix(exe, " (deleted)")
}

// normalizeExe turns the path the kernel reports for a running executable
// into the path it was installed at, so an update while it runs does not
// change it: the file may have been replaced (" (deleted)"), and npm moves
// a package it replaces to a hidden folder next to it.
func normalizeExe(exe string) string {
	return restoreRetired(trimDeleted(exe))
}

// restoreRetired turns node_modules/(@scope/).<name>-<hash> back into
// node_modules/(@scope/)<name>, where npm installed the package before it
// moved it aside (retirePath of @npmcli/arborist). The hash comes from the
// original folder's path, so a folder that merely looks like one is kept.
func restoreRetired(exe string) string {
	elems := strings.Split(exe, "/")
	for i := 1; i < len(elems); i++ {
		scoped := i >= 2 && elems[i-2] == "node_modules" && strings.HasPrefix(elems[i-1], "@")
		if elems[i-1] != "node_modules" && !scoped {
			continue
		}
		name, hash, ok := retiredName(elems[i])
		if !ok {
			continue
		}
		if pathSafeHash(strings.Join(append(elems[:i:i], name), "/")) == hash {
			elems[i] = name
		}
	}
	return strings.Join(elems, "/")
}

// retiredName splits a folder name such as ".claude-code-1devilah". The hash
// has letters and digits only, so the name ends at the last '-'. No package
// name starts with '.', so neither does a name it gives back: "." and ".."
// would make a path that does not say where the program is.
func retiredName(elem string) (name, hash string, ok bool) {
	dash := strings.LastIndexByte(elem, '-')
	if !strings.HasPrefix(elem, ".") || dash < 2 {
		return "", "", false
	}
	name, hash = elem[1:dash], elem[dash+1:]
	if name[0] == '.' || hash == "" || len(hash) > 8 || strings.IndexFunc(hash, func(c rune) bool { return !isAlnum(c) }) >= 0 {
		return "", "", false
	}
	return name, hash, true
}

// pathSafeHash is npm's: the first 8 letters and digits of the base64 sha1
// of the folder's path.
func pathSafeHash(s string) string {
	sum := sha1.Sum([]byte(s))
	var hash strings.Builder
	for _, c := range base64.StdEncoding.EncodeToString(sum[:]) {
		if isAlnum(c) && hash.Len() < 8 {
			hash.WriteRune(c)
		}
	}
	return hash.String()
}

func isAlnum(c rune) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9'
}

// approvalID is the part of the approval key that names a program: its
// path, with the element that holds the version as "*" for installs that
// keep each version apart. Updating such an install then keeps the approval.
// npm installs keep one path across versions and stay as they are, as does
// every other program.
func approvalID(exe string) string {
	elems := strings.Split(exe, "/")
	n := len(elems)
	switch {
	// Claude Code: .../claude/versions/<version>, a file per version.
	case n >= 3 && elems[n-3] == "claude" && elems[n-2] == "versions" && elems[n-1] != "":
		elems[n-1] = "*"
	// Codex and its daemon: .../packages/<kind>/releases/<version>/bin/codex.
	case n >= 6 && elems[n-6] == "packages" && (elems[n-5] == "standalone" || elems[n-5] == "app-server-daemon") &&
		elems[n-4] == "releases" && elems[n-3] != "" && elems[n-2] == "bin" && elems[n-1] == "codex":
		elems[n-3] = "*"
	default:
		return exe
	}
	return strings.Join(elems, "/")
}

// dolgateExe is where a release bridge expects the app that runs Dolgate:
// the bridge is <app>/resources/bin/dolgate-mcp and the app <app>/dolgate,
// /opt/Dolgate/dolgate for the deb and rpm packages.
func dolgateExe(bridge string) string {
	return path.Join(path.Dir(bridge), "..", "..", "dolgate")
}

// errText is what an error says without its path, such as "permission
// denied".
func errText(err error) string {
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Err.Error()
	}
	return err.Error()
}
