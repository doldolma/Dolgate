//go:build darwin || linux

package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestConnAlive(t *testing.T) {
	dir, err := os.MkdirTemp("", "dgm")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	listener, err := net.Listen("unix", filepath.Join(dir, "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	connect := func() (net.Conn, net.Conn) {
		t.Helper()
		client, err := net.Dial("unix", filepath.Join(dir, "s"))
		if err != nil {
			t.Fatal(err)
		}
		server, err := listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { client.Close(); server.Close() })
		return client, server
	}

	client, server := connect()
	if !connAlive(client) {
		t.Error("an idle connection is not alive")
	}
	if !connAlive(client) {
		t.Error("checking consumed the connection")
	}
	if _, err := server.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if connAlive(client) {
		t.Error("a connection with an unexpected byte is alive")
	}

	client, server = connect()
	server.Close()
	if connAlive(client) {
		t.Error("a connection closed by the server is alive")
	}
}
