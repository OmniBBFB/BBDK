//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

// UserConfigDir is ~/Library/Application Support on macOS and
// $XDG_CONFIG_HOME (default ~/.config) on Linux. This profile is plaintext.
func devicePath() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(base) {
		return "", errors.New("missing user configuration directory")
	}
	return filepath.Join(base, "Workspace", "remote.json"), nil
}

func protect(data []byte) ([]byte, error)   { return data, nil }
func unprotect(data []byte) ([]byte, error) { return data, nil }

func private(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0077 == 0 &&
		(info.IsDir() || st.Nlink == 1)
}

// Reject links and shared files before reading or replacing a pairing.
// Keep the directory handle open for all operations, even if its name moves.
func checkProfile(root *os.Root, name string) error {
	dir, err := os.Lstat(root.Name())
	if err != nil {
		return err
	}
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !dir.IsDir() || !private(dir) || !os.SameFile(dir, opened) {
		return errors.New("unsafe Workspace profile directory")
	}
	file, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !file.Mode().IsRegular() || !private(file) {
		return errors.New("unsafe Workspace device profile")
	}
	return nil
}
