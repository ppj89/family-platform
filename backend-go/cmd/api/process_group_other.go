//go:build !unix

package main

import "os/exec"

// runInProcessGroup just runs the command off Unix; the API only runs on Linux.
func runInProcessGroup(command *exec.Cmd) error { return command.Run() }
