package heartbeat

import (
	"errors"
	"runtime"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/softwaregate"
)

// software_update_gate (wave 1 of the "ask before closing apps" design,
// docs/superpowers/specs/2026-12-13-software-update-user-prompt-design.md).
//
// The handler does not block: it starts (or finds) the gate and returns
// tools.StatusDeferred, which no delivery path sends. The gate answers once,
// later, through deliverSoftwareGateResult — status "completed", stdout
// {"gate":"go","reason":...} or {"gate":"cancelled"}. Holding a pool worker
// for hours instead would starve every other command on a small pool, be
// failed by the shutdown path, and be reported "interrupted" by the command
// journal after a restart; the gate's own ledger re-arms it instead.

func init() {
	handlerRegistry[tools.CmdSoftwareUpdateGate] = handleSoftwareUpdateGate
	handlerRegistry[tools.CmdSoftwareUpdateGateCancel] = handleSoftwareUpdateGateCancel
}

var errSoftwareGateUnavailable = errors.New("software update gate is not available on this agent")

func handleSoftwareUpdateGate(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	if h.softwareGate == nil {
		return tools.NewErrorResult(errSoftwareGateUnavailable, time.Since(start).Milliseconds())
	}
	p, err := softwaregate.ParsePayload(cmd.Payload, time.Now())
	if err != nil {
		log.Warn("refusing software_update_gate", "commandId", cmd.ID, "error", err.Error())
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if err := h.softwareGate.Begin(cmd.ID, p); err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	return tools.CommandResult{Status: tools.StatusDeferred}
}

func handleSoftwareUpdateGateCancel(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	if h.softwareGate == nil {
		return tools.NewErrorResult(errSoftwareGateUnavailable, time.Since(start).Milliseconds())
	}
	gateID, err := softwaregate.ParseCancelPayload(cmd.Payload)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	wasRunning := h.softwareGate.Cancel(gateID)
	return tools.NewSuccessResult(map[string]any{
		"gateCommandId": gateID,
		"wasRunning":    wasRunning,
	}, time.Since(start).Milliseconds())
}

// newSoftwareGate wires the gate to the session broker, the session detector
// and the result paths.
func (h *Heartbeat) newSoftwareGate() *softwaregate.Manager {
	notify := chainedRebootNotify(
		func(title, body, urgency string) {
			if h.sessionBroker != nil {
				h.sessionBroker.BroadcastNotification(title, body, urgency)
			}
		},
		patching.DesktopNotify,
		func() bool {
			return h.sessionBroker != nil && len(h.sessionBroker.SessionsWithScope("notify")) > 0
		},
	)
	return softwaregate.NewManager(softwaregate.Deps{
		LedgerPath: softwaregate.LedgerPath(config.GetDataDir()),
		AgentID: func() string {
			if h.config == nil {
				return ""
			}
			return h.config.AgentID
		},
		ListSessions: func() ([]sessionbroker.DetectedSession, error) {
			return sessionbroker.ListSessionsComplete(sessionbroker.NewSessionDetector())
		},
		// Only the Windows detector reports a signed-out machine as an
		// empty list we can trust (see classifyConsentOccupancy).
		TrustEmptySessionList: runtime.GOOS == "windows",
		Ask: func(req ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error) {
			if h.sessionBroker == nil {
				return ipc.NotifyResult{}, nil
			}
			return h.sessionBroker.RequestNotificationDecision(req, timeout)
		},
		Notify: func(title, body string) { notify(title, body, "critical") },
		Report: h.deliverSoftwareGateResult,
	})
}

// deliverSoftwareGateResult sends the gate's one late result the way
// processCommand sends any result: REST first, then the websocket or the
// outbox the next connect flushes.
func (h *Heartbeat) deliverSoftwareGateResult(commandID, stdout string) {
	result := tools.CommandResult{Status: "completed", Stdout: stdout}
	if err := h.submitCommandResult(commandID, result); err != nil {
		log.Warn("software update gate result not accepted over REST; falling back to websocket/outbox",
			"commandId", commandID, "error", err.Error())
		h.deliverResultOrOutbox(toWSCommandResult(commandID, result))
	}
}
