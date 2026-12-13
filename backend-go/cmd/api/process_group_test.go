//go:build linux

package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The fake wget leaves a helper behind, as BusyBox wget leaves ssl_client.
func TestFetchListingWithWgetKillsLeftoverHelper(t *testing.T) {
	for name, exitCode := range map[string]int{"success": 0, "failure": 1} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			pidFile := filepath.Join(dir, "helper.pid")
			script := fmt.Sprintf("#!/bin/sh\nsleep 30 >/dev/null </dev/null &\necho $! > '%s'\necho listing\nexit %d\n", pidFile, exitCode)
			if err := os.WriteFile(filepath.Join(dir, "wget"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

			started := time.Now()
			body, ok := fetchCommunityHotDealListingWithWget(context.Background(), "https://example.invalid/")
			if elapsed := time.Since(started); elapsed > 3*time.Second {
				t.Fatalf("fetch waited for the helper: %s", elapsed)
			}
			if ok != (exitCode == 0) {
				t.Fatalf("ok = %v, body = %q", ok, body)
			}

			raw, err := os.ReadFile(pidFile)
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil {
				t.Fatal(err)
			}
			for deadline := time.Now().Add(2 * time.Second); processRunning(pid); time.Sleep(20 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("helper %d is still running", pid)
				}
			}
		})
	}
}

// processRunning treats a killed but not yet reaped process as gone.
func processRunning(pid int) bool {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	_, after, found := strings.Cut(string(stat), ") ")
	return found && !strings.HasPrefix(after, "Z")
}
