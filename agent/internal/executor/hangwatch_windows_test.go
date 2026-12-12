//go:build windows

package executor

import (
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// popupScript shows a Yes/No message box from powershell.exe and waits on it,
// like an installer started by the guarded update asking a question on the
// service desktop.
const popupScript = "$null = (New-Object -ComObject WScript.Shell).Popup('Are you sure?', 0, 'BreezeHangTest', 4)\nexit 0"

func useFastScriptHangLimits(t *testing.T) {
	t.Helper()
	orig := scriptHangLimits
	t.Cleanup(func() { scriptHangLimits = orig })
	scriptHangLimits = hangwatch.Limits{Sample: 200 * time.Millisecond, MinRun: 0, IdleAfter: 1500 * time.Millisecond, CPUNoise: 150 * time.Millisecond, IONoise: 1 << 20}
}

func TestExecuteHangWatchStopsScriptWaitingOnDialog(t *testing.T) {
	useFastScriptHangLimits(t)
	start := time.Now()
	result, err := newTestExecutor().Execute(ScriptExecution{
		ID:         "hangwatch-on",
		ScriptType: ScriptTypePowerShell,
		Script:     popupScript,
		Timeout:    90,
		HangWatch:  true,
	})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if !strings.Contains(result.Error, "is waiting for input on a hidden window: 'BreezeHangTest: Are you sure?'") {
		t.Fatalf("expected the hang error, got error %q (stderr %q)", result.Error, result.Stderr)
	}
	if result.ExitCode != -1 || !strings.Contains(result.Stderr, "BreezeHangTest") {
		t.Fatalf("unexpected result %+v", result)
	}
	if time.Since(start) > 60*time.Second {
		t.Fatalf("the hang took %s to detect", time.Since(start))
	}
}

func TestExecuteWithoutHangWatchRunsToTimeout(t *testing.T) {
	useFastScriptHangLimits(t)
	result, err := newTestExecutor().Execute(ScriptExecution{
		ID:         "hangwatch-off",
		ScriptType: ScriptTypePowerShell,
		Script:     popupScript,
		Timeout:    8,
	})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if !strings.Contains(result.Error, "timed out") {
		t.Fatalf("without the opt-in the script must run to its timeout, got %q", result.Error)
	}
}

// leftoverScript starts a detached child (its own console, so it holds none of
// the script's output pipes) running command, then exits 0 at once: the shape
// of winget's uninstallPrevious running an NSIS Uninstall.exe that relaunches
// itself from %TEMP% and returns.
func leftoverScript(command string) string {
	return "Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-Command','" + command + "'\nexit 0"
}

func TestExecuteHangWatchStopsALeftoverWaitingOnDialogAfterExit(t *testing.T) {
	useFastScriptHangLimits(t)
	start := time.Now()
	result, err := newTestExecutor().Execute(ScriptExecution{
		ID:         "hangwatch-leftover",
		ScriptType: ScriptTypePowerShell,
		Script:     leftoverScript("$null = (New-Object -ComObject WScript.Shell).Popup(''Are you sure?'', 0, ''BreezeHangTest'', 4)"),
		Timeout:    90,
		HangWatch:  true,
	})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	// The script itself finished: its exit code stands, and the hang is
	// reported beside the stopped leftover rather than failing the run.
	if result.ExitCode != 0 || result.HungOnWindow || result.Error != "" {
		t.Fatalf("unexpected result %+v", result)
	}
	if !strings.Contains(result.Stderr, "[breeze: stopped ") ||
		!strings.Contains(result.Stderr, "is waiting for input on a hidden window: 'BreezeHangTest: Are you sure?'") {
		t.Fatalf("stderr = %q", result.Stderr)
	}
	if time.Since(start) > 60*time.Second {
		t.Fatalf("the leftover's hang took %s to detect", time.Since(start))
	}
}

func TestExecuteHangWatchLetsALeftoverFinish(t *testing.T) {
	useFastScriptHangLimits(t)
	start := time.Now()
	result, err := newTestExecutor().Execute(ScriptExecution{
		ID:         "hangwatch-leftover-finishes",
		ScriptType: ScriptTypePowerShell,
		Script:     leftoverScript("Start-Sleep -Seconds 2"),
		Timeout:    90,
		HangWatch:  true,
	})
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if result.ExitCode != 0 || result.Error != "" || strings.Contains(result.Stderr, "[breeze:") {
		t.Fatalf("unexpected result %+v", result)
	}
	if elapsed := time.Since(start); elapsed < 2*time.Second {
		t.Fatalf("returned after %s, before the leftover had finished", elapsed)
	}
}
