// Package softwaregate asks the signed-in user before a Software tab update
// closes their apps (design: docs/superpowers/specs/2026-12-13-software-update-
// user-prompt-design.md, wave 1).
//
// The API sends a software_update_gate command. The agent answers it ONCE,
// when it is time to update ("go", with a reason) or when the gate is
// cancelled; the API then dispatches the guarded update script. In between,
// the agent asks the user (the legacy Yes/No decision path restart prompts
// use), waits for the computer to go idle, and enforces the deadline. The
// state lives in a small ledger in the agent data dir so a restart re-arms it.
//
// Untagged on purpose: every rule here is pure Go and must run in CI on every
// OS (the Windows-only parts are behind the injected decision function).
package softwaregate

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// Wire contract (wave 1). Both sides must match exactly.
const (
	CommandGate       = "software_update_gate"
	CommandGateCancel = "software_update_gate_cancel"

	ReasonCloseNow       = "close_now"
	ReasonIdle           = "idle"
	ReasonDeadline       = "deadline"
	ReasonNobodySignedIn = "nobody_signed_in"
)

// Defaults applied when the payload leaves a field out or sends nonsense.
// Wave 1 hard-codes the same values in the API.
const (
	defaultIdleMinutes       = 15
	defaultMaxPostpones      = 3
	defaultPostponeMinutes   = 60
	defaultAskTimeoutMinutes = 10
	// maxAskTimeoutMinutes matches the helper's own clamp
	// (userhelper maxNotifyPromptTimeoutMs = 600 s).
	maxAskTimeoutMinutes = 10
	// maxDeadlineAhead refuses a payload whose deadline is absurdly far out;
	// the settings range tops out at 72 h.
	maxDeadlineAhead = 7 * 24 * time.Hour

	maxListedNames = 8
	maxNameRunes   = 60
)

// Package is one update the gate is for (display only).
type Package struct {
	PackageID string `json:"packageId"`
	Name      string `json:"name"`
}

// Payload is the software_update_gate command payload.
type Payload struct {
	Packages          []Package `json:"packages"`
	Programs          []string  `json:"programs"`
	DeadlineAt        time.Time `json:"deadlineAt"`
	IdleMinutes       int       `json:"idleMinutes"`
	MaxPostpones      int       `json:"maxPostpones"`
	PostponeMinutes   int       `json:"postponeMinutes"`
	AskTimeoutMinutes int       `json:"askTimeoutMinutes"`
}

type rawPayload struct {
	Packages          []Package `json:"packages"`
	Programs          []string  `json:"programs"`
	DeadlineAt        string    `json:"deadlineAt"`
	IdleMinutes       *int      `json:"idleMinutes"`
	MaxPostpones      *int      `json:"maxPostpones"`
	PostponeMinutes   *int      `json:"postponeMinutes"`
	AskTimeoutMinutes *int      `json:"askTimeoutMinutes"`
}

// ParsePayload decodes and normalises a gate payload. now bounds the deadline.
func ParsePayload(m map[string]any, now time.Time) (Payload, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return Payload{}, fmt.Errorf("invalid payload: %w", err)
	}
	var r rawPayload
	if err := json.Unmarshal(raw, &r); err != nil {
		return Payload{}, fmt.Errorf("invalid payload: %w", err)
	}
	if strings.TrimSpace(r.DeadlineAt) == "" {
		return Payload{}, errors.New("deadlineAt is required")
	}
	deadline, err := time.Parse(time.RFC3339Nano, r.DeadlineAt)
	if err != nil {
		return Payload{}, fmt.Errorf("deadlineAt is not an ISO-8601 time: %w", err)
	}
	if deadline.After(now.Add(maxDeadlineAhead)) {
		return Payload{}, fmt.Errorf("deadlineAt is more than %s ahead", maxDeadlineAhead)
	}
	p := Payload{
		DeadlineAt:        deadline.UTC(),
		IdleMinutes:       intOr(r.IdleMinutes, defaultIdleMinutes, 1),
		MaxPostpones:      intOr(r.MaxPostpones, defaultMaxPostpones, 0),
		PostponeMinutes:   intOr(r.PostponeMinutes, defaultPostponeMinutes, 1),
		AskTimeoutMinutes: intOr(r.AskTimeoutMinutes, defaultAskTimeoutMinutes, 1),
	}
	if p.AskTimeoutMinutes > maxAskTimeoutMinutes {
		p.AskTimeoutMinutes = maxAskTimeoutMinutes
	}
	for _, pkg := range r.Packages {
		pkg.Name = cleanName(pkg.Name)
		if pkg.Name == "" {
			continue
		}
		p.Packages = append(p.Packages, pkg)
	}
	for _, prog := range r.Programs {
		if prog = cleanName(prog); prog != "" {
			p.Programs = append(p.Programs, prog)
		}
	}
	if len(p.Packages) == 0 {
		return Payload{}, errors.New("packages is empty")
	}
	return p, nil
}

// intOr returns *v when present and >= min, otherwise def.
func intOr(v *int, def, min int) int {
	if v == nil || *v < min {
		return def
	}
	return *v
}

// cleanName keeps a display name to one short line.
func cleanName(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > maxNameRunes {
		r := []rune(s)
		s = strings.TrimSpace(string(r[:maxNameRunes-1])) + "…"
	}
	return s
}

// ParseCancelPayload returns the gate command id a cancel names.
func ParseCancelPayload(m map[string]any) (string, error) {
	id, _ := m["gateCommandId"].(string)
	id = strings.TrimSpace(id)
	if id == "" {
		return "", errors.New("gateCommandId is required")
	}
	if len(id) > 128 || strings.ContainsAny(id, "/\\\x00") {
		return "", errors.New("gateCommandId is invalid")
	}
	return id, nil
}

// GoStdout is the one-line result for a "go" decision.
func GoStdout(reason string) string {
	b, _ := json.Marshal(struct {
		Gate   string `json:"gate"`
		Reason string `json:"reason"`
	}{"go", reason})
	return string(b)
}

// CancelledStdout is the one-line result for a cancelled gate.
const CancelledStdout = `{"gate":"cancelled"}`
