//go:build darwin || linux

package main

import (
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

// connAlive peeks without blocking. An idle connection that Dolgate has not
// closed has nothing to read yet.
func connAlive(conn net.Conn) bool {
	sc, ok := conn.(syscall.Conn)
	if !ok {
		return false
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return false
	}
	var peekErr error
	if err := raw.Read(func(fd uintptr) bool {
		var b [1]byte
		_, _, peekErr = unix.Recvfrom(int(fd), b[:], unix.MSG_PEEK|unix.MSG_DONTWAIT)
		return true
	}); err != nil {
		return false
	}
	return peekErr == unix.EAGAIN
}
