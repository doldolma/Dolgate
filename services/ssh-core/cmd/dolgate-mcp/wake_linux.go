package main

import (
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"
)

func installedApp() string {
	self, err := os.Readlink("/proc/self/exe")
	if err != nil || !strings.HasSuffix(trimDeleted(self), "/resources/bin/dolgate-mcp") {
		return ""
	}
	app := dolgateExe(trimDeleted(self))
	if stat, err := os.Stat(app); err != nil || !stat.Mode().IsRegular() {
		return ""
	}
	return app
}

func dataFolders() []string {
	var folders []string
	if config := os.Getenv("XDG_CONFIG_HOME"); config != "" {
		folders = append(folders, filepath.Join(config, dataName))
	}
	if home, err := os.UserHomeDir(); err == nil {
		folders = append(folders, filepath.Join(home, ".config", dataName))
	}
	if me, err := user.Current(); err == nil {
		folders = append(folders, filepath.Join(me.HomeDir, ".config", dataName))
	}
	return folders
}

// startApp starts the app in a session of its own, so it stays when the
// agent's terminal closes. Without a display, such as over SSH, there is
// nowhere to show it.
func startApp(app string) error {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		return errors.New("no display")
	}
	dolgate := exec.Command(app, openedByAgent)
	dolgate.Env = desktopEnv(os.Environ())
	dolgate.Dir, _ = os.UserHomeDir()
	dolgate.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := dolgate.Start(); err != nil {
		return err
	}
	go func() { _ = dolgate.Wait() }()
	return nil
}
