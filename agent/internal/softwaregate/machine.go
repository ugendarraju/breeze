package softwaregate

import (
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

var log = logging.L("softwaregate")

const (
	// warnBefore is when the "apps will close in 5 minutes" notice goes out.
	warnBefore = 5 * time.Minute
	// minAskWindow: an ask that would have less than this before the warning
	// is not started; the warning and the deadline take over.
	minAskWindow = time.Minute
	// retryAskAfter is how soon an ask that reached nobody is tried again.
	retryAskAfter = time.Minute
)

// Session view: what the session list says about the people at this computer.
type sessionView int

const (
	// sessUnknown: the list failed, was incomplete, or a session could not be
	// read. Neither idle nor empty.
	sessUnknown sessionView = iota
	sessBusy
	sessIdle
	sessNobody
)

func (v sessionView) String() string {
	switch v {
	case sessBusy:
		return "busy"
	case sessIdle:
		return "idle"
	case sessNobody:
		return "nobody"
	default:
		return "unknown"
	}
}

// classifySessions turns a session list into a view. Only a complete,
// successful list is evidence:
//   - an error (including ErrSessionListIncomplete), a full list, or any
//     session whose user could not be read = unknown;
//   - sessions of type "services" or with no user are not interactive;
//   - zero interactive sessions = nobody signed in (only when trustEmpty: a
//     Mac's console-user API cannot tell "nobody" from "could not read");
//   - idle = every interactive session reports IdleKnown and IdleFor >= idle;
//     an unknown idle time counts as busy.
func classifySessions(sessions []sessionbroker.DetectedSession, err error, idle time.Duration, trustEmpty bool) sessionView {
	if err != nil || len(sessions) >= sessionbroker.MaxDetectedSessions {
		return sessUnknown
	}
	interactive := 0
	allIdle := true
	for _, s := range sessions {
		if s.Type == "services" {
			continue
		}
		if s.UsernameUnknown {
			return sessUnknown
		}
		if s.Username == "" {
			continue
		}
		interactive++
		if !s.IdleKnown || s.IdleFor < idle {
			allIdle = false
		}
	}
	switch {
	case interactive == 0 && trustEmpty:
		return sessNobody
	case interactive == 0:
		return sessUnknown
	case allIdle:
		return sessIdle
	default:
		return sessBusy
	}
}

type actionKind int

const (
	actWait actionKind = iota
	actWarn
	actAsk
	actGo
)

type action struct {
	kind       actionKind
	reason     string        // actGo
	askTimeout time.Duration // actAsk
}

func (l *Ledger) deadline() time.Time { return l.Payload.DeadlineAt }
func (l *Ledger) warnAt() time.Time   { return l.deadline().Add(-warnBefore) }

// goAt is when the deadline run may start: the deadline, but never sooner than
// warnBefore after the warning actually went out. A gate re-armed or woken
// after its deadline (agent down, laptop asleep, command delivered late) warns
// first and closes apps 5 minutes later, never at once.
func (l *Ledger) goAt() time.Time {
	if !l.WarnedAt.IsZero() {
		if g := l.WarnedAt.Add(warnBefore); g.After(l.deadline()) {
			return g
		}
	}
	return l.deadline()
}

// plan decides the next step for l at now. Pure: the runner performs the
// action and calls plan again.
func plan(l *Ledger, now time.Time, sess sessionView) action {
	if l.Reason != "" {
		return action{kind: actGo, reason: l.Reason}
	}
	if !l.Warned && !now.Before(l.warnAt()) {
		return action{kind: actWarn}
	}
	if l.Warned && !now.Before(l.goAt()) {
		return action{kind: actGo, reason: ReasonDeadline}
	}
	// "Nobody signed in" comes only from the session list, never from a
	// prompt that reached nobody (a signed-in user without a helper).
	if sess == sessNobody {
		return action{kind: actGo, reason: ReasonNobodySignedIn}
	}
	// Idle counts once the user has been asked (or asking reached nobody):
	// the prompt is what tells them an idle computer will update.
	if l.State == stateIdleWait && sess == sessIdle {
		return action{kind: actGo, reason: ReasonIdle}
	}
	if l.shouldAsk(now) {
		timeout := time.Duration(l.Payload.AskTimeoutMinutes) * time.Minute
		if room := l.warnAt().Sub(now); room < timeout {
			timeout = room
		}
		if !l.Warned && timeout >= minAskWindow {
			return action{kind: actAsk, askTimeout: timeout}
		}
	}
	return action{kind: actWait}
}

func (l *Ledger) shouldAsk(now time.Time) bool {
	if l.State == stateAsking {
		return true
	}
	if !l.RetryAskAt.IsZero() && !now.Before(l.RetryAskAt) {
		return true
	}
	return !l.NextAskAt.IsZero() && !now.Before(l.NextAskAt) && l.PostponesUsed < l.Payload.MaxPostpones
}

// nextWake is the earliest time plan's answer can change on its own (the
// runner also re-checks the session list every tick).
func nextWake(l *Ledger, now time.Time, tick time.Duration) time.Time {
	wake := now.Add(tick)
	for _, t := range []time.Time{l.goAt(), l.NextAskAt, l.RetryAskAt} {
		if !t.IsZero() && t.After(now) && t.Before(wake) {
			wake = t
		}
	}
	if !l.Warned && l.warnAt().After(now) && l.warnAt().Before(wake) {
		wake = l.warnAt()
	}
	return wake
}

// Answer kinds from one ask.
type answerKind int

const (
	answerYes answerKind = iota
	answerLater
	answerTimeout
	answerNotShown
)

// classifyAnswer reads the broker's reply.
//
// The helper answers a prompt it could not draw because another prompt is
// open (notifyPromptMu.TryLock) with a toast and Delivered=true, no click —
// the same reply as a dialog whose countdown ran out. The two differ in time:
// a countdown takes the whole window, the busy case returns at once. So a
// no-click reply well inside the window is "not shown" (retry), not a
// timeout.
func classifyAnswer(clicked string, delivered bool, err error, elapsed, timeout time.Duration) answerKind {
	if err != nil || !delivered {
		return answerNotShown
	}
	switch clicked {
	case ActionCloseNow:
		return answerYes
	case ActionLater:
		return answerLater
	case "":
		if elapsed < timeout/2 {
			return answerNotShown
		}
		return answerTimeout
	default:
		// A label we never offered: no decision.
		return answerTimeout
	}
}

// applyAnswer updates l after an ask. It returns a go reason when the answer
// decides the gate.
func applyAnswer(l *Ledger, now time.Time, a answerKind) string {
	postpone := time.Duration(l.Payload.PostponeMinutes) * time.Minute
	switch a {
	case answerYes:
		l.Reason = ReasonCloseNow
		return ReasonCloseNow
	case answerLater:
		l.PostponesUsed++
		l.State = stateIdleWait
		l.RetryAskAt = time.Time{}
		l.NextAskAt = time.Time{}
		if l.PostponesUsed < l.Payload.MaxPostpones {
			l.NextAskAt = now.Add(postpone)
		}
	case answerTimeout:
		// Unanswered: postponed without spending one. The user is probably
		// away, which the idle check handles.
		l.State = stateIdleWait
		l.RetryAskAt = time.Time{}
		l.NextAskAt = now.Add(postpone)
	case answerNotShown:
		l.State = stateIdleWait
		l.RetryAskAt = now.Add(retryAskAfter)
	}
	return ""
}
