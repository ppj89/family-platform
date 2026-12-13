//go:build unix

package main

import (
	"os/exec"
	"syscall"
)

// runInProcessGroup runs the command in its own process group and kills
// whatever is left of that group once the command has finished, however it
// finished. BusyBox wget forks an ssl_client helper for https, and the helper
// stays alive waiting for the server when wget gives up on its own timeout.
func runInProcessGroup(command *exec.Cmd) error {
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	killGroup := func() error {
		return syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
	}
	command.Cancel = killGroup
	if err := command.Start(); err != nil {
		return err
	}
	// The group ID stays reserved while any member is alive; with no member
	// left the signal fails harmlessly.
	defer func() { _ = killGroup() }()
	return command.Wait()
}
