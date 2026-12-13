package heartbeat

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/softwaregate"
)

const testGateID = "6a1f0b8e-2c3d-4e5f-8a9b-0c1d2e3f4a5b"

func newTestSoftwareGate(t *testing.T, reports chan [2]string) *softwaregate.Manager {
	t.Helper()
	m := softwaregate.NewManager(softwaregate.Deps{
		LedgerPath: filepath.Join(t.TempDir(), softwaregate.LedgerFile),
		AgentID:    func() string { return "agent-1" },
		Report:     func(id, stdout string) { reports <- [2]string{id, stdout} },
	})
	t.Cleanup(m.Stop)
	return m
}

func gatePayload() map[string]any {
	return map[string]any{
		"packages":          []any{map[string]any{"packageId": "p1", "name": "Google Chrome"}},
		"programs":          []any{"Google Chrome"},
		"deadlineAt":        time.Now().Add(8 * time.Hour).UTC().Format(time.RFC3339),
		"idleMinutes":       15,
		"maxPostpones":      3,
		"postponeMinutes":   60,
		"askTimeoutMinutes": 10,
	}
}

func TestSoftwareGateHandlerDefersAndCancelAnswers(t *testing.T) {
	reports := make(chan [2]string, 4)
	h := &Heartbeat{softwareGate: newTestSoftwareGate(t, reports)}

	res := handleSoftwareUpdateGate(h, Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGate, Payload: gatePayload()})
	if res.Status != tools.StatusDeferred {
		t.Fatalf("gate result = %+v, want deferred", res)
	}
	if got := h.softwareGate.ActiveCommandID(); got != testGateID {
		t.Fatalf("active gate = %q", got)
	}

	cancel := handleSoftwareUpdateGateCancel(h, Command{
		ID: "7a1f0b8e-2c3d-4e5f-8a9b-0c1d2e3f4a5b", Type: tools.CmdSoftwareUpdateGateCancel,
		Payload: map[string]any{"gateCommandId": testGateID},
	})
	if cancel.Status != "completed" {
		t.Fatalf("cancel result = %+v", cancel)
	}
	select {
	case r := <-reports:
		if r[0] != testGateID || r[1] != softwaregate.CancelledStdout {
			t.Fatalf("gate answer = %v", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled gate never answered")
	}
}

func TestSoftwareGateHandlerRejectsBadPayload(t *testing.T) {
	h := &Heartbeat{softwareGate: newTestSoftwareGate(t, make(chan [2]string, 1))}
	p := gatePayload()
	delete(p, "deadlineAt")
	res := handleSoftwareUpdateGate(h, Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGate, Payload: p})
	if res.Status != "failed" || res.Error == "" {
		t.Fatalf("result = %+v, want failed", res)
	}
	if h.softwareGate.ActiveCommandID() != "" {
		t.Fatal("a refused gate started")
	}
}

func TestSoftwareGateHandlerWithoutManagerFails(t *testing.T) {
	res := handleSoftwareUpdateGate(&Heartbeat{}, Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGate, Payload: gatePayload()})
	if res.Status != "failed" {
		t.Fatalf("result = %+v", res)
	}
}

// The gate answers from its own ledger; a journal entry would report it
// "interrupted" on the next start instead of letting the ledger re-arm it.
func TestSoftwareGateIsNotJournaled(t *testing.T) {
	if journalable(Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGate}) {
		t.Fatal("software_update_gate must not be journaled")
	}
	if !journalable(Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGateCancel}) {
		t.Fatal("the cancel is an ordinary command and stays journaled")
	}
}

// The cancel must never queue behind other work in the pool.
func TestSoftwareGateCancelIsLifecycle(t *testing.T) {
	if !isLifecycleCommand(tools.CmdSoftwareUpdateGateCancel) {
		t.Fatal("software_update_gate_cancel must bypass the worker pool")
	}
	if isLifecycleCommand(tools.CmdSoftwareUpdateGate) {
		t.Fatal("the gate itself is ordinary work")
	}
}

// A deferred result is not submitted over REST by the poll path.
func TestProcessCommandDoesNotSubmitDeferred(t *testing.T) {
	reports := make(chan [2]string, 4)
	h := &Heartbeat{softwareGate: newTestSoftwareGate(t, reports)}
	// No server is configured: a submit attempt would need h.config and panic
	// or fail loudly. processCommand must return before trying.
	h.processCommand(Command{ID: testGateID, Type: tools.CmdSoftwareUpdateGate, Payload: gatePayload()})
	if h.softwareGate.ActiveCommandID() != testGateID {
		t.Fatal("gate did not start")
	}
}
