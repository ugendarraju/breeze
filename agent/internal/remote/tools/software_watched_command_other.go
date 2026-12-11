//go:build !windows

package tools

import (
	"context"
	"os/exec"
)

func prepareWatchedCommand(*exec.Cmd) {}

// runAttemptCommand keeps the plain CommandContext behaviour off Windows: on
// timeout only the package manager itself is killed. There is no hidden
// desktop to watch here, and a process-group SIGKILL would reach dpkg/rpm in
// the middle of a transaction and leave the package database interrupted.
// Its timeout error is not DeadlineExceeded, so the next manager is still
// tried, as before.
func runAttemptCommand(_ context.Context, cmd *exec.Cmd) ([]byte, error) {
	return cmd.CombinedOutput()
}
