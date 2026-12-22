package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"io"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

func check(e error) {
	if e != nil {
		panic(e)
	}
}

var active atomic.Int32

func serve(c net.Conn, cfg *ssh.ServerConfig, root string) {
	defer c.Close()
	_, chs, rs, e := ssh.NewServerConn(c, cfg)
	check(e)
	go ssh.DiscardRequests(rs)
	for ch := range chs {
		go func() {
			sc, requests, e := ch.Accept()
			check(e)
			defer sc.Close()
			for r := range requests {
				switch r.Type {
				case "subsystem":
					r.Reply(true, nil)
					s, e := sftp.NewServer(sc, sftp.WithServerWorkingDirectory(root))
					check(e)
					s.Serve()
					s.Close()
					return
				case "exec":
					var cmd struct{ Cmd string }
					ssh.Unmarshal(r.Payload, &cmd)
					r.Reply(true, nil)
					active.Add(1)
					defer active.Add(-1)
					if strings.Contains(cmd.Cmd, "big") {
						// 16MiB of numbered lines and then a line of its own, so the
						// end that comes back can be told from the start.
						var out bytes.Buffer
						for i := 0; out.Len() < 16<<20; i++ {
							fmt.Fprintf(&out, "line %08d\n", i)
						}
						out.WriteString("the real last line\n")
						io.Copy(sc, &out)
					} else {
						time.Sleep(500 * time.Millisecond)
						fmt.Fprint(sc, cmd.Cmd)
					}
					sc.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{0}))
					return
				// MCP 는 사람이 여는 것과 같은 연결(터미널 셸)을 연다 — 셸은 받아 두고 명령은 exec 로 돈다.
				case "pty-req", "env", "window-change":
					r.Reply(true, nil)
				case "shell":
					r.Reply(true, nil)
					fmt.Fprint(sc, "$ ")
					go io.Copy(io.Discard, sc)
				default:
					panic(r.Type)
				}
			}
		}()
	}
}

func main() {
	root, e := os.MkdirTemp("", "poc")
	check(e)
	defer os.RemoveAll(root)
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	k, _ := ssh.NewSignerFromKey(priv)
	cfg := &ssh.ServerConfig{PasswordCallback: func(m ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		if m.User() == "test" && string(p) == "fixture" {
			return nil, nil
		}
		return nil, fmt.Errorf("invalid")
	}, KeyboardInteractiveCallback: func(m ssh.ConnMetadata, c ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
		a, e := c("", "", []string{"OTP"}, []bool{false})
		if e == nil && a[0] == "fixture" && m.User() == "test:target" {
			return nil, nil
		}
		return nil, fmt.Errorf("invalid")
	}}
	cfg.AddHostKey(k)
	l, e := net.Listen("tcp", "127.0.0.1:0")
	check(e)
	defer l.Close()
	go func() {
		for {
			c, e := l.Accept()
			if e != nil {
				return
			}
			go serve(c, cfg, root)
		}
	}()
	fmt.Println(l.Addr().(*net.TCPAddr).Port, base64.StdEncoding.EncodeToString(k.PublicKey().Marshal()), root)
	io.Copy(io.Discard, os.Stdin)
}
