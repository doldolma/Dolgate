// Command dolgate-mcp is the stdio MCP server that agents such as Claude and
// Codex start. It forwards tool calls to the Dolgate app over a local socket,
// opens the app when it is closed (wake.go), and Dolgate runs it with
// --identify to find out which program connected.
//
//	dolgate-mcp --socket <path>
//	dolgate-mcp --identify packaged|dev
package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

// releaseBuild is "true" in packaged builds (-ldflags "-X main.releaseBuild=true").
// A release bridge refuses a server that is not signed by its own team as
// Dolgate on macOS, or is not the app it was installed with on Linux
// (verifyServer). That keeps out other users and other programs, not code
// running as the same user.
var releaseBuild string

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) != 2 {
		return 2
	}
	switch args[0] {
	case "--identify":
		peer, err := identify(args[1] == "packaged")
		if err != nil {
			// One line for Dolgate's log; Dolgate refuses the client either way.
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		_, _ = os.Stdout.Write(encodeLine(peer))
		return 0
	case "--socket":
		signal.Ignore(syscall.SIGPIPE)
		tools, err := loadCatalog()
		if err != nil {
			return 1
		}
		bridge := newClient(args[1])
		return (&server{out: &lineWriter{w: os.Stdout}, tools: tools, forward: bridge.request}).serve(os.Stdin)
	}
	return 2
}
