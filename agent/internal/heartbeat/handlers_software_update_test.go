package heartbeat

import (
	"fmt"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// fork: winget can remove the old version and then fail or hang on the new
// installer, so the inventory is re-reported after a failed update too.
func TestHandleSoftwareUpdateReReportsOnSuccessAndFailure(t *testing.T) {
	for name, result := range map[string]tools.CommandResult{
		"completed": tools.NewSuccessResult(map[string]any{"action": "update"}, 1),
		"failed":    tools.NewErrorResult(fmt.Errorf("Linphone-6.2.5-win64.exe is waiting for input on a hidden window: 'Setup'"), 1),
	} {
		t.Run(name, func(t *testing.T) {
			orig := updateSoftware
			t.Cleanup(func() { updateSoftware = orig })
			updateSoftware = func(map[string]any) tools.CommandResult { return result }

			fired := false
			h := &Heartbeat{sendSoftwareInventoryFn: func() { fired = true }}
			if got := handleSoftwareUpdate(h, Command{Payload: map[string]any{"name": "Linphone"}}); got.Status != result.Status {
				t.Fatalf("status %q, want %q", got.Status, result.Status)
			}
			if !fired {
				t.Fatal("expected the software inventory to be re-reported")
			}
		})
	}
	if res := handleSoftwareUpdate(nil, Command{Payload: map[string]any{"name": ""}}); res.Status == "completed" {
		t.Fatal("an empty name must fail validation")
	}
}
