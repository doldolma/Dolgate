//go:build windows

package main

import (
	"net"
	"time"

	winio "github.com/Microsoft/go-winio"
)

// dial connects to Dolgate's named pipe (\\.\pipe\dolgate-<user>-<hash>-mcp),
// which --socket names on Windows.
func dial(path string, timeout time.Duration) (net.Conn, error) {
	return winio.DialPipe(path, &timeout)
}
