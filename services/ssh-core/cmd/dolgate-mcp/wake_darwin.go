package main

import (
	"context"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"time"
)

func installedApp() string {
	self, err := os.Executable()
	if err != nil {
		return ""
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return ""
	}
	return bundleOf(self)
}

func dataFolders() []string {
	me, err := user.Current()
	if err != nil {
		return nil
	}
	return []string{filepath.Join(me.HomeDir, "Library/Application Support", dataName)}
}

// startApp opens the app like Finder does, but leaves the program that the
// user works in at the front (-g). open hands its environment to the app, so
// it gets an empty one: the agent's has its tokens and settings. macOS adds
// what an app opened from Finder has.
func startApp(app string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	open := exec.CommandContext(ctx, "/usr/bin/open", "-g", app, "--args", openedByAgent)
	open.Env = []string{}
	return open.Run()
}
