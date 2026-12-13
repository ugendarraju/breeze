package heartbeat

// fork: tamper protection v1 (internal/tamperguard). Kept in its own file so
// heartbeat.go carries one response field and one call.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"

	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/tamperguard"
)

var tamperProtectionHook atomic.Pointer[func(bool)]

// SetTamperProtectionHook registers the receiver of the server's
// tamperProtection value (the agent's tamperguard.Guard).
func SetTamperProtectionHook(f func(bool)) {
	if f == nil {
		tamperProtectionHook.Store(nil)
		return
	}
	tamperProtectionHook.Store(&f)
}

// applyTamperProtection forwards the server's value. An absent field (parked
// beat, older server) keeps the current state.
func applyTamperProtection(response *HeartbeatResponse) {
	if response == nil || response.Parked || response.TamperProtection == nil {
		return
	}
	if f := tamperProtectionHook.Load(); f != nil {
		(*f)(*response.TamperProtection)
	}
}

// SendTamperEvents posts events to /agents/:id/tamper-events in one attempt
// (no retry: the caller keeps them spooled and the shutdown path has a small
// budget).
func (h *Heartbeat) SendTamperEvents(ctx context.Context, events []tamperguard.Event) error {
	body, err := json.Marshal(map[string]any{"events": events})
	if err != nil {
		return err
	}
	url := fmt.Sprintf("%s/api/v1/agents/%s/tamper-events", h.serverURL(), h.config.AgentID)
	if !h.loopReady("POST", url) {
		return fmt.Errorf("tamper-events route not ready")
	}
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}
	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, httputil.RetryConfig{MaxRetries: 0})
	if err != nil {
		h.noteLoopAnswer("POST", url, err)
		return err
	}
	defer resp.Body.Close()
	if h.noteParkedRefusal(resp) {
		return fmt.Errorf("refused: device awaiting assignment")
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		err := fmt.Errorf("tamper-events returned %d: %s", resp.StatusCode, string(msg))
		switch resp.StatusCode {
		case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
			return fmt.Errorf("%w: %v", tamperguard.ErrRejected, err)
		}
		return err
	}
	return nil
}
