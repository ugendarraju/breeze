//go:build windows

package tools

import (
	"context"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// prepareWatchedCommand adds CREATE_NO_WINDOW: a console program started by
// the service would otherwise get a visible console window on the service
// desktop, which the hang watcher must not mistake for installer UI.
func prepareWatchedCommand(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}

// runAttemptCommand runs one uninstall or update attempt in a watched process
// tree, so a hidden dialog or a timeout stops the whole installer tree.
func runAttemptCommand(ctx context.Context, cmd *exec.Cmd) ([]byte, error) {
	return runWatchedCommand(ctx, cmd)
}
