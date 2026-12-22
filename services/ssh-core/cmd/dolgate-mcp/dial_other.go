//go:build !windows

package main

import (
	"net"
	"time"
)

// dial connects to Dolgate's socket.
func dial(path string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("unix", path, timeout)
}
