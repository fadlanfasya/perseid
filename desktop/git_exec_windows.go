//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

// CREATE_NO_WINDOW prevents Windows (especially Windows 11 with Windows Terminal)
// from flashing or spawning console windows when a GUI binary runs console tools like git.exe.
const winCreateNoWindow = 0x08000000

func hideCmdWindow(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= winCreateNoWindow
}

func openFolderTerminal(folderPath string) error {
	if info, err := os.Stat(folderPath); err != nil || !info.IsDir() {
		return fmt.Errorf("workspace folder does not exist: %s", folderPath)
	}
	if wtPath, err := exec.LookPath("wt.exe"); err == nil && wtPath != "" {
		cmd := exec.Command(wtPath, "-d", folderPath)
		return cmd.Start()
	}
	if pwshPath, err := exec.LookPath("pwsh.exe"); err == nil && pwshPath != "" {
		cmd := exec.Command("cmd.exe", "/c", "start", "", pwshPath, "-NoExit", "-WorkingDirectory", folderPath)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd.Start()
	}
	cmd := exec.Command("cmd.exe", "/c", "start", "", "powershell.exe", "-NoExit", "-Command", "Set-Location -LiteralPath '"+escapePowerShellSingleQuoted(folderPath)+"'")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Start()
}

func escapePowerShellSingleQuoted(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if r == '\'' {
			out = append(out, '\'', '\'')
		} else {
			out = append(out, r)
		}
	}
	return string(out)
}
