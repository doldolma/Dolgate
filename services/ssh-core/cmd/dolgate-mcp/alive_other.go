//go:build !darwin && !linux && !windows

package main

import "net"

// connAlive cannot peek on this platform, so every call gets a fresh
// connection.
func connAlive(net.Conn) bool {
	return false
}
