//go:build windows

package main

import (
	"net"
	"unsafe"
)

// connAlive peeks without reading. An idle connection that Dolgate has not
// closed has nothing to read yet; a closed one fails as a broken pipe.
func connAlive(conn net.Conn) bool {
	pipe, ok := pipeHandle(conn)
	if !ok {
		return false
	}
	var available uint32
	r, _, _ := procPeekNamedPipe.Call(uintptr(pipe), 0, 0, 0, uintptr(unsafe.Pointer(&available)), 0)
	return r != 0 && available == 0
}
