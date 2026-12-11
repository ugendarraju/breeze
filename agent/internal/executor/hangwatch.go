package executor

import (
	"strings"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// Hidden-window hang watching for scripts (fork). The guarded software update
// runs winget as SYSTEM; an installer that shows a dialog anyway waits on the
// service's invisible desktop until the script timeout. With HangWatch set the
// script's job is watched (hangwatch) and stopped as soon as it is idle behind
// a visible window, and the run fails with that window's text.

// scriptHangLimits is a seam so tests can shrink the thresholds.
var scriptHangLimits = hangwatch.DefaultLimits

// scriptHangWatchWanted: opted in, running as SYSTEM in the agent's own
// process (never the user helper), and contained in a job, which is the only
// tree the watcher can see and stop.
func scriptHangWatchWanted(script ScriptExecution, contained, jobValid bool) bool {
	if !script.HangWatch || !contained || !jobValid {
		return false
	}
	runAs := strings.TrimSpace(script.RunAs)
	return runAs == "" || strings.EqualFold(runAs, "system")
}

// applyScriptHang records a hang as a failed run. HungOnWindow makes the
// heartbeat report status failed, not timeout, even when the quoted window
// text itself contains "timed out".
func applyScriptHang(result *ScriptResult, hang *hangwatch.HangError) {
	result.ExitCode = -1
	result.HungOnWindow = true
	result.Error = hang.Error()
	if result.Stderr != "" && !strings.HasSuffix(result.Stderr, "\n") {
		result.Stderr += "\n"
	}
	result.Stderr += hang.Error()
}

func noScriptHang() *hangwatch.HangError { return nil }
