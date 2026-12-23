//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
)

func hideCmdWindow(_ *exec.Cmd) {}

func openFolderTerminal(folderPath string) error {
	if info, err := os.Stat(folderPath); err != nil || !info.IsDir() {
		return fmt.Errorf("workspace folder does not exist: %s", folderPath)
	}
	if runtime.GOOS == "darwin" {
		return exec.Command("open", "-a", "Terminal", folderPath).Start()
	}
	candidates := [][]string{
		{"x-terminal-emulator", "--working-directory", folderPath},
		{"gnome-terminal", "--working-directory", folderPath},
		{"konsole", "--workdir", folderPath},
		{"xterm"},
	}
	for _, args := range candidates {
		if bin, err := exec.LookPath(args[0]); err == nil && bin != "" {
			cmd := exec.Command(bin, args[1:]...)
			cmd.Dir = folderPath
			return cmd.Start()
		}
	}
	return fmt.Errorf("no supported terminal application found on PATH")
}
