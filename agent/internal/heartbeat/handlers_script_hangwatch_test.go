package heartbeat

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/executor"
)

// The API sets payload "hangWatch": true on the guarded update dispatch only;
// this is the one link between that opt-in and the executor's watcher.
func TestScriptHangWatchFromPayload(t *testing.T) {
	cases := []struct {
		name    string
		payload map[string]any
		want    bool
	}{
		{"true", map[string]any{"hangWatch": true}, true},
		{"false", map[string]any{"hangWatch": false}, false},
		{"missing", map[string]any{}, false},
		{"nil payload", nil, false},
		{"string is not a bool", map[string]any{"hangWatch": "true"}, false},
		{"snake case is not read", map[string]any{"hang_watch": true}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := scriptHangWatchFromPayload(tc.payload); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestScriptResultStatus(t *testing.T) {
	cases := []struct {
		name   string
		result executor.ScriptResult
		want   string
	}{
		{"success", executor.ScriptResult{ExitCode: 0}, "completed"},
		{"non-zero exit", executor.ScriptResult{ExitCode: 2}, "failed"},
		{"timeout", executor.ScriptResult{ExitCode: -1, Error: "script execution timed out after 300s"}, "timeout"},
		{"hang", executor.ScriptResult{ExitCode: -1, HungOnWindow: true,
			Error: "setup.exe is waiting for input on a hidden window: 'Setup: Close the app first'"}, "failed"},
		// The window text is the installer's own: a dialog saying "timed out"
		// must not turn a hang into a timeout.
		{"hang whose window text says timed out", executor.ScriptResult{ExitCode: -1, HungOnWindow: true,
			Error: "setup.exe is waiting for input on a hidden window: 'Setup: Download failed: the operation timed out'"}, "failed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := tc.result
			if got := scriptResultStatus(&r); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
