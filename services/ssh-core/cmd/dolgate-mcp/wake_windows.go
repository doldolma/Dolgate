package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
)

func installedApp() string {
	self, err := os.Executable()
	if err != nil || !strings.HasSuffix(strings.ToLower(self), `\resources\bin\dolgate-mcp.exe`) {
		return ""
	}
	app := dolgateExeWindows(self)
	if stat, err := os.Stat(app); err != nil || !stat.Mode().IsRegular() {
		return ""
	}
	return app
}

// dataFolders has both ways to write the folder, because Dolgate hashes the
// path as Electron gives it.
func dataFolders() []string {
	roaming, err := windows.KnownFolderPath(windows.FOLDERID_RoamingAppData, 0)
	if err != nil {
		return nil
	}
	return []string{roaming + `\` + strings.ReplaceAll(dataName, "/", `\`), roaming + `\` + dataName}
}

// startApp has Explorer start the app, as if the user did. What the bridge
// starts itself belongs to the agent: it gets the agent's environment and
// rights, ends with the agent's job, and under an agent from the Microsoft
// Store (Claude Desktop, ChatGPT) it writes to that agent's own copy of the
// registry and of AppData.
func startApp(app string) error {
	started := make(chan error, 1)
	go func() {
		// COM belongs to the thread that set it up.
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		started <- startWithExplorer(app)
	}()
	select {
	case err := <-started:
		return err
	case <-time.After(10 * time.Second):
		return errors.New("Explorer did not answer")
	}
}

// startWithExplorer calls ShellExecute of the Shell.Application object that
// lives in Explorer. ShellWindows leads to it, by way of the desktop's window.
func startWithExplorer(app string) error {
	const (
		desktop           = uint32(8) // SWC_DESKTOP
		minimizedInactive = 7         // SW_SHOWMINNOACTIVE
	)
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil {
		return err
	}
	defer ole.CoUninitialize()
	shellWindows := ole.NewGUID("{9BA05972-F6A8-11CF-A442-00A0C90A8F39}")
	unknown, err := ole.CreateInstance(shellWindows, ole.IID_IUnknown)
	if err != nil {
		return err
	}
	defer unknown.Release()
	explorer, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return err
	}
	defer explorer.Release()
	window, err := object(oleutil.CallMethod(explorer, "Item", desktop))
	if err != nil {
		return err
	}
	defer window.Release()
	view, err := object(oleutil.GetProperty(window, "Document"))
	if err != nil {
		return err
	}
	defer view.Release()
	shell, err := object(oleutil.GetProperty(view, "Application"))
	if err != nil {
		return err
	}
	defer shell.Release()
	_, err = oleutil.CallMethod(shell, "ShellExecute", app, openedByAgent, filepath.Dir(app), "open", minimizedInactive)
	return err
}

// object is the object in a result of Explorer, which has none when there is
// no desktop.
func object(result *ole.VARIANT, err error) (*ole.IDispatch, error) {
	if err != nil {
		return nil, err
	}
	if found := result.ToIDispatch(); found != nil {
		return found, nil
	}
	return nil, errors.New("Explorer has no desktop")
}
