package main

import (
	"errors"
	"net"
	"os"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

// identify reports the program that started the bridge connected on
// descriptor 3. Dolgate passes the accepted socket there, so the peer comes
// from the kernel and never from what the client sends. Without code
// signatures there is nothing that packaged mode could check in addition.
func identify(bool) (*peer, error) {
	return system().identify(3)
}

// system reads the running processes of this machine.
func system() procfs {
	return procfs{
		euid:    uint32(os.Geteuid()),
		self:    os.Getpid(),
		peer:    peerCred,
		pinPeer: pinPeer,
		pin:     openPidfd,
		stat:    readStat,
		exe:     func(pid int) (string, error) { return os.Readlink(procFile(pid, "exe")) },
		exeInfo: exeInfo,
		dirInfo: func(dir string) (fileInfo, error) {
			var st unix.Stat_t
			err := unix.Stat(dir, &st)
			return fileInfo{uid: st.Uid, mode: st.Mode, gid: st.Gid}, err
		},
		privateGroup: privateGroup,
	}
}

// privateGroup reads /etc/passwd and /etc/group, which every user may read.
func privateGroup(gid uint32) bool {
	passwd, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return false
	}
	group, err := os.ReadFile("/etc/group")
	if err != nil {
		return false
	}
	return privateGroupIn(gid, uint32(os.Geteuid()), uint32(os.Getegid()), passwd, group)
}

func procFile(pid int, name string) string {
	return "/proc/" + strconv.Itoa(pid) + "/" + name
}

// peerCred returns who connected the socket fd, as it was when it connected.
func peerCred(fd int) (int, uint32, error) {
	cred, err := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	if err != nil {
		return 0, 0, err
	}
	return int(cred.Pid), cred.Uid, nil
}

// processFD is a pidfd (Linux 5.3 and later).
type processFD int

// exited reports whether the process ended: a pidfd turns readable then.
func (fd processFD) exited() bool {
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	for {
		n, err := unix.Poll(fds, 0)
		if err == unix.EINTR {
			continue
		}
		return err != nil || n != 0
	}
}

func (fd processFD) close() {
	_ = unix.Close(int(fd))
}

// openPidfd pins a process by pid. Kernels before 5.3 do not know the call,
// and some sandboxes refuse calls they do not know (EPERM): then the check
// relies on reading everything twice.
func openPidfd(pid int) (pidfd, error) {
	fd, err := unix.PidfdOpen(pid, 0)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
		return nil, errNoPidfd
	}
	if err != nil {
		return nil, err
	}
	return processFD(fd), nil
}

// pinPeer takes the pidfd the kernel keeps for the process that connected
// (SO_PEERPIDFD, Linux 6.5), which a process that got the pid later cannot
// stand for. Older kernels open one by pid.
func pinPeer(fd, pid int) (pidfd, error) {
	peerFD, err := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_PEERPIDFD)
	if errors.Is(err, unix.ENOPROTOOPT) {
		return openPidfd(pid)
	}
	if err != nil {
		return nil, err
	}
	return processFD(peerFD), nil
}

func readStat(pid int) (procStat, error) {
	data, err := os.ReadFile(procFile(pid, "stat"))
	if err != nil {
		return procStat{}, err
	}
	return parseStat(data)
}

// exeInfo reads the owner and mode of the executable through
// /proc/<pid>/exe, which still leads to it once it was deleted or replaced.
// O_PATH needs no permission to read the file itself.
func exeInfo(pid int) (fileInfo, error) {
	fd, err := unix.Open(procFile(pid, "exe"), unix.O_PATH|unix.O_CLOEXEC, 0)
	if err != nil {
		return fileInfo{}, err
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fileInfo{}, err
	}
	return fileInfo{uid: st.Uid, mode: st.Mode, gid: st.Gid}, nil
}

// verifyServer accepts a server running as the same user. A release bridge
// also wants the server to be the app it was installed with, so
// /opt/Dolgate/resources/bin/dolgate-mcp talks only to /opt/Dolgate/dolgate.
// Like on macOS that keeps out other users and other programs at the
// socket, not code running as the same user.
func verifyServer(conn net.Conn) error {
	sc, ok := conn.(syscall.Conn)
	if !ok {
		return errUnverified
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return errUnverified
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil || credErr != nil || cred.Uid != uint32(os.Geteuid()) {
		return errUnverified
	}
	if releaseBuild != "true" {
		return nil
	}
	self, err := os.Readlink("/proc/self/exe")
	if err != nil || cred.Pid <= 0 {
		return errUnverified
	}
	app, err := os.Readlink(procFile(int(cred.Pid), "exe"))
	if err != nil || trimDeleted(app) != dolgateExe(trimDeleted(self)) {
		return errUnverified
	}
	return nil
}
