//go:build !linux && !windows && !(darwin && cgo)

package main

import "net"

func identify(bool) (*peer, error) {
	return nil, errUnsupported
}

// verifyServer cannot check the server on this platform, so it refuses it.
func verifyServer(net.Conn) error {
	return errUnverified
}
