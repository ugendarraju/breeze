//go:build !windows

package executor

import (
	"context"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// startScriptHangWatch is a no-op off Windows: there is no hidden service
// desktop for a dialog to wait on.
func startScriptHangWatch(ScriptExecution, *runningExecution, context.CancelFunc) func() *hangwatch.HangError {
	return noScriptHang
}

// listJobLeftovers: there is no Job Object off Windows.
func listJobLeftovers(jobHandle) []string { return nil }
