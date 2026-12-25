//go:build !darwin && !linux && !windows

package main

import "errors"

func installedApp() string { return "" }

func dataFolders() []string { return nil }

func startApp(string) error { return errors.ErrUnsupported }
