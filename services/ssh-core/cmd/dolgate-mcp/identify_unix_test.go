//go:build linux || (darwin && cgo)

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// identifyWith runs --identify in a child process with fd as its descriptor 3.
func identifyWith(t *testing.T, fd *os.File, mode string) (int, []byte) {
	t.Helper()
	code, output, _ := identifyRun(t, fd, mode)
	return code, output
}

// identifyRun is identifyWith that also returns the reason the child gave
// on stderr.
func identifyRun(t *testing.T, fd *os.File, mode string) (int, []byte, string) {
	t.Helper()
	cmd := childCommand(t, "--identify", mode)
	cmd.ExtraFiles = []*os.File{fd}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode(), output, reasonLine(stderr.String())
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0, output, reasonLine(stderr.String())
}

// reasonLine is the first line of stderr: a test binary built with -cover
// adds a warning of its own when it exits.
func reasonLine(stderr string) string {
	line, _, _ := strings.Cut(stderr, "\n")
	return line
}

func socketPair(t *testing.T) (*os.File, *os.File) {
	t.Helper()
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	ours, theirs := os.NewFile(uintptr(fds[0]), "ours"), os.NewFile(uintptr(fds[1]), "theirs")
	t.Cleanup(func() { ours.Close(); theirs.Close() })
	return ours, theirs
}

// jsonKeys lists the fields of a JSON object, sorted and joined by commas.
func jsonKeys(t *testing.T, object []byte) string {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(object, &fields); err != nil {
		t.Fatalf("not a JSON object: %s", object)
	}
	var keys []string
	for key := range fields {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return strings.Join(keys, ",")
}
