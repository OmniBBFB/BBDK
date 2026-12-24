//go:build darwin || linux

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestUnixWorkspaceProfile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
	config := filepath.Join(home, "config")
	if runtime.GOOS == "darwin" {
		config = filepath.Join(home, "Library", "Application Support")
	}
	path, err := devicePath()
	if err != nil || path != filepath.Join(config, "Workspace", "remote.json") {
		t.Fatalf("device path: %q %v", path, err)
	}
	d, err := loadDevice(path)
	if err != nil {
		t.Fatal(err)
	}
	for p, mode := range map[string]os.FileMode{filepath.Dir(path): 0700, path: 0600} {
		info, err := os.Lstat(p)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("expected %q mode %o: %v %v", p, mode, info, err)
		}
	}
	restored, err := loadDevice(path)
	if err != nil || !bytes.Equal(restored.Private, d.Private) {
		t.Fatalf("identity did not survive restart: %v", err)
	}
}

func TestUnixRejectsUnsafeProfile(t *testing.T) {
	for _, scenario := range []string{"directory-mode", "file-mode", "directory-link", "file-link", "dangling-link", "hard-link"} {
		t.Run(scenario, func(t *testing.T) {
			base := t.TempDir()
			dir := filepath.Join(base, "Workspace")
			path := filepath.Join(dir, "remote.json")
			d, err := loadDevice(path)
			if err != nil {
				t.Fatal(err)
			}
			other := filepath.Join(base, "other")
			switch scenario {
			case "directory-mode":
				err = os.Chmod(dir, 0755)
			case "file-mode":
				err = os.Chmod(path, 0644)
			case "directory-link", "file-link":
				target := path
				if scenario == "directory-link" {
					target = dir
				}
				if err = os.Rename(target, other); err == nil {
					err = os.Symlink(other, target)
				}
			case "dangling-link":
				path = filepath.Join(dir, "dangling")
				err = os.Symlink(other, path)
			case "hard-link":
				err = os.Link(path, other)
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err = loadDevice(path); err == nil {
				t.Error("read or regenerated identity at unsafe path")
			}
			if err = d.save(path); err == nil {
				t.Error("wrote to unsafe path")
			}
		})
	}
}
