package softwaregate

import (
	"errors"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	defaultTick     = 60 * time.Second
	stopWait        = 2 * time.Second
	maxFinishedSeen = 32
)

// ErrStopped is returned by Begin after Stop.
var ErrStopped = errors.New("agent is shutting down")

// Deps are the gate's seams. Everything that touches the OS, the clock or the
// server is injected so the state machine runs in tests without any of them.
type Deps struct {
	// LedgerPath is where the active gate is persisted.
	LedgerPath string
	// AgentID is the current enrollment; a ledger from another one is dropped.
	AgentID func() string

	// Now and After are the clock. After must return a channel that fires
	// once after d. Defaults: time.Now, time.After.
	Now   func() time.Time
	After func(d time.Duration) <-chan time.Time
	// Tick is how often the session list is re-checked. Default 60 s.
	Tick time.Duration
	// Location renders the deadline in the prompt. Default time.Local.
	Location *time.Location

	// ListSessions is the session detector (sessionbroker.ListSessionsComplete).
	ListSessions func() ([]sessionbroker.DetectedSession, error)
	// TrustEmptySessionList: an empty list means nobody is signed in. True on
	// Windows; false where the detector cannot tell "nobody" from "unknown".
	TrustEmptySessionList bool

	// Ask is the legacy decision path (sessionbroker RequestNotificationDecision).
	Ask func(req ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error)
	// Notify shows a plain notice (toast).
	Notify func(title, body string)
	// Report delivers the gate command's one result: status "completed" with
	// stdout as given. It may block while it delivers.
	Report func(commandID, stdout string)
}

// Manager owns the one active gate on this device.
type Manager struct {
	d Deps

	mu       sync.Mutex
	active   *run
	stopped  bool
	finished map[string]string // command id -> stdout already reported
	order    []string
}

type run struct {
	id         string // immutable copy of l.CommandID, read under Manager.mu
	l          Ledger // owned by the run's goroutine
	cancel     chan struct{}
	cancelOnce sync.Once
	stop       chan struct{}
	done       chan struct{}
}

func newRun(l Ledger) *run {
	return &run{id: l.CommandID, l: l, cancel: make(chan struct{}), stop: make(chan struct{}), done: make(chan struct{})}
}

func (r *run) cancelRun() { r.cancelOnce.Do(func() { close(r.cancel) }) }

// NewManager builds a manager; nothing runs until Rearm or Begin.
func NewManager(d Deps) *Manager {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.After == nil {
		d.After = time.After
	}
	if d.Tick <= 0 {
		d.Tick = defaultTick
	}
	if d.AgentID == nil {
		d.AgentID = func() string { return "" }
	}
	return &Manager{d: d, finished: make(map[string]string)}
}

// Begin starts the gate for commandID. A gate already running for the same id
// is left alone (the server may deliver a command twice); a gate for another
// id is replaced, and the old one answers {"gate":"cancelled"}.
func (m *Manager) Begin(commandID string, p Payload) error {
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return ErrStopped
	}
	if m.active != nil && m.active.id == commandID {
		m.mu.Unlock()
		return nil
	}
	if out, ok := m.finished[commandID]; ok {
		// Already answered (or cancelled before it arrived): answer the same
		// again rather than asking the user a second time.
		m.mu.Unlock()
		go m.report(commandID, out)
		return nil
	}
	l := newLedger(commandID, m.d.AgentID(), p, m.d.Now())
	if err := saveLedger(m.d.LedgerPath, l); err != nil {
		log.Warn("software update gate ledger not saved; the gate will not survive a restart",
			"commandId", commandID, "error", err.Error())
	}
	old := m.active
	r := newRun(l)
	m.active = r
	m.mu.Unlock()

	if old != nil {
		log.Info("software update gate replaced by a newer one",
			"oldCommandId", old.id, "commandId", commandID)
		old.cancelRun()
	}
	go m.loop(r)
	return nil
}

// Cancel cancels the gate named by gateCommandID; the gate answers
// {"gate":"cancelled"}. A gate this agent does not hold (never arrived, lost
// with a ledger) is answered cancelled too, and remembered so a late delivery
// of it does not start. Reports whether a running gate was cancelled.
func (m *Manager) Cancel(gateCommandID string) bool {
	m.mu.Lock()
	if r := m.active; r != nil && r.id == gateCommandID {
		m.active = nil
		removeLedger(m.d.LedgerPath)
		m.rememberLocked(gateCommandID, CancelledStdout)
		m.mu.Unlock()
		r.cancelRun()
		return true
	}
	if _, ok := m.finished[gateCommandID]; ok {
		m.mu.Unlock()
		return false
	}
	m.rememberLocked(gateCommandID, CancelledStdout)
	m.mu.Unlock()
	go m.report(gateCommandID, CancelledStdout)
	return false
}

// Rearm resumes the gate saved in the ledger, if any (agent start). A gate
// whose deadline passed while the agent was down goes at once.
func (m *Manager) Rearm() {
	m.mu.Lock()
	if m.active != nil || m.stopped {
		m.mu.Unlock()
		return
	}
	l, ok := loadLedger(m.d.LedgerPath, m.d.AgentID())
	if !ok {
		m.mu.Unlock()
		return
	}
	r := newRun(l)
	m.active = r
	m.mu.Unlock()
	log.Info("software update gate re-armed from the ledger",
		"commandId", l.CommandID, "deadlineAt", l.Payload.DeadlineAt.Format(time.RFC3339), "state", l.State)
	go m.loop(r)
}

// Stop ends the running gate WITHOUT answering it, so the next start re-arms
// it from the ledger.
func (m *Manager) Stop() {
	m.mu.Lock()
	m.stopped = true
	r := m.active
	m.mu.Unlock()
	if r == nil {
		return
	}
	close(r.stop)
	select {
	case <-r.done:
	case <-time.After(stopWait):
	}
}

// ActiveCommandID returns the running gate's command id ("" when none).
func (m *Manager) ActiveCommandID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active == nil {
		return ""
	}
	return m.active.id
}

func (m *Manager) rememberLocked(id, stdout string) {
	if _, ok := m.finished[id]; !ok {
		m.order = append(m.order, id)
	}
	m.finished[id] = stdout
	for len(m.order) > maxFinishedSeen {
		delete(m.finished, m.order[0])
		m.order = m.order[1:]
	}
}

// persist saves r's ledger if r is still the active gate (a replaced or
// cancelled gate must not overwrite its successor's file).
func (m *Manager) persist(r *run) {
	l := r.l
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != r {
		return
	}
	if err := saveLedger(m.d.LedgerPath, l); err != nil {
		log.Warn("software update gate ledger not saved", "commandId", l.CommandID, "error", err.Error())
	}
}

// finish clears r after its answer was handed off.
func (m *Manager) finish(r *run, stdout string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active == r {
		m.active = nil
		removeLedger(m.d.LedgerPath)
	}
	m.rememberLocked(r.id, stdout)
}

func (m *Manager) report(commandID, stdout string) {
	if m.d.Report != nil {
		m.d.Report(commandID, stdout)
	}
}

func (m *Manager) sessions(idle time.Duration) sessionView {
	if m.d.ListSessions == nil {
		return sessUnknown
	}
	list, err := m.d.ListSessions()
	return classifySessions(list, err, idle, m.d.TrustEmptySessionList)
}

func (m *Manager) loop(r *run) {
	defer close(r.done)
	id := r.id
	idle := time.Duration(r.l.Payload.IdleMinutes) * time.Minute
	for {
		select {
		case <-r.stop:
			return
		case <-r.cancel:
			log.Info("software update gate cancelled", "commandId", id)
			m.report(id, CancelledStdout)
			return
		default:
		}

		now := m.d.Now()
		act := plan(&r.l, now, m.sessions(idle))
		switch act.kind {
		case actGo:
			r.l.Reason = act.reason
			m.persist(r) // before the hand-off: a crash re-sends, never re-asks
			out := GoStdout(act.reason)
			log.Info("software update gate: time to update", "commandId", id, "reason", act.reason)
			m.report(id, out)
			m.finish(r, out)
			return
		case actWarn:
			if m.d.Notify != nil {
				m.d.Notify(WarningTitle, warningBody(r.l.Payload))
			}
			r.l.Warned = true
			r.l.WarnedAt = now
			m.persist(r)
		case actAsk:
			kind, ok := m.ask(r, now, act.askTimeout)
			if !ok {
				continue // stopped or cancelled; the top of the loop handles it
			}
			before := r.l
			applyAnswer(&r.l, m.d.Now(), kind)
			if kind == answerNotShown {
				// Retried every minute while nobody can be asked (no helper,
				// another prompt open): keep it out of the log and off the
				// disk. Only the asking -> idle_wait move is worth a write; a
				// lost retry time just means asking again after a restart.
				log.Debug("software update gate prompt reached nobody; retrying", "commandId", id)
				if before.State != r.l.State {
					m.persist(r)
				}
				continue
			}
			log.Info("software update gate: user prompt answered", "commandId", id,
				"answer", kind, "postponesUsed", r.l.PostponesUsed, "state", r.l.State)
			m.persist(r)
		case actWait:
			wake := nextWake(&r.l, now, m.d.Tick)
			select {
			case <-r.stop:
				return
			case <-r.cancel:
				continue
			case <-m.d.After(wake.Sub(now)):
			}
		}
	}
}

// ask shows the prompt and waits for its answer. ok is false when the gate
// was stopped or cancelled meanwhile (the dialog, if any, runs out on its own).
func (m *Manager) ask(r *run, now time.Time, timeout time.Duration) (answerKind, bool) {
	if m.d.Ask == nil {
		return answerNotShown, true
	}
	req := ipc.NotifyRequest{
		Title:     PromptTitle,
		Body:      promptBody(r.l.Payload, m.d.Location, now, isLastPostponement(&r.l)),
		Urgency:   "critical",
		Actions:   []string{ActionCloseNow, ActionLater},
		TimeoutMs: int(timeout.Milliseconds()),
	}
	type reply struct {
		res ipc.NotifyResult
		err error
	}
	ch := make(chan reply, 1)
	go func() {
		res, err := m.d.Ask(req, timeout)
		ch <- reply{res, err}
	}()
	select {
	case <-r.stop:
		return 0, false
	case <-r.cancel:
		return 0, false
	case a := <-ch:
		elapsed := m.d.Now().Sub(now)
		if a.err != nil {
			log.Debug("software update gate prompt not delivered", "commandId", r.id, "error", a.err.Error())
		}
		return classifyAnswer(a.res.ActionClicked, a.res.Delivered, a.err, elapsed, timeout), true
	}
}

func (a answerKind) String() string {
	switch a {
	case answerYes:
		return "close_now"
	case answerLater:
		return "later"
	case answerTimeout:
		return "timeout"
	default:
		return "not_shown"
	}
}
