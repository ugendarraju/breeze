package websocket

import (
	"testing"
)

// A "deferred" result (tools.StatusDeferred, software_update_gate) is not a
// result at all: the handler delivers the real one later. Nothing is queued,
// outboxed or handed off for it.
func TestDeferredResultIsNeverSent(t *testing.T) {
	c := newTestClient("http://127.0.0.1:1", func(cmd Command) CommandResult {
		return CommandResult{Status: "deferred"}
	})
	rec := &orderRecorder{}
	wireOutbox(c, rec)

	c.processCommand(Command{ID: "11111111-1111-4111-8111-111111111111", Type: "software_update_gate"})
	if n := len(c.resultChan); n != 0 {
		t.Fatalf("queued = %d, want 0", n)
	}
	if got := rec.get(); len(got) != 0 {
		t.Fatalf("deferred result reached the outbox or hand-off: %v", got)
	}
}
