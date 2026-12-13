package softwaregate

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// fakeClock is a simulated clock: After advances it by d and fires at once,
// so a whole gate (hours of waiting) runs in microseconds.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func (c *fakeClock) After(d time.Duration) <-chan time.Time {
	c.Advance(d)
	ch := make(chan time.Time, 1)
	ch <- c.Now()
	return ch
}

type report struct{ id, stdout string }

type harness struct {
	t       *testing.T
	clock   *fakeClock
	path    string
	reports chan report

	mu       sync.Mutex
	asks     []ipc.NotifyRequest
	notices  []string
	answer   func(n int, req ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error)
	sessions func(now time.Time) []sessionbroker.DetectedSession
	agentID  string
}

func newHarness(t *testing.T) *harness {
	return &harness{
		t:       t,
		clock:   &fakeClock{t: t0},
		path:    filepath.Join(t.TempDir(), LedgerFile),
		reports: make(chan report, 16),
		agentID: "agent-1",
		sessions: func(time.Time) []sessionbroker.DetectedSession {
			return []sessionbroker.DetectedSession{busyUser()}
		},
		answer: func(int, ipc.NotifyRequest, time.Duration) (ipc.NotifyResult, error) {
			return ipc.NotifyResult{}, nil
		},
	}
}

func busyUser() sessionbroker.DetectedSession {
	return sessionbroker.DetectedSession{Username: "u", Type: "console", IdleKnown: true, IdleFor: time.Minute}
}

func idleUser() sessionbroker.DetectedSession {
	return sessionbroker.DetectedSession{Username: "u", Type: "console", IdleKnown: true, IdleFor: time.Hour}
}

func (h *harness) manager() *Manager {
	return NewManager(Deps{
		LedgerPath: h.path,
		AgentID:    func() string { return h.agentID },
		Now:        h.clock.Now,
		After:      h.clock.After,
		Tick:       time.Minute,
		Location:   time.UTC,
		ListSessions: func() ([]sessionbroker.DetectedSession, error) {
			h.mu.Lock()
			f := h.sessions
			h.mu.Unlock()
			return f(h.clock.Now()), nil
		},
		TrustEmptySessionList: true,
		Ask: func(req ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error) {
			h.mu.Lock()
			h.asks = append(h.asks, req)
			n := len(h.asks)
			f := h.answer
			h.mu.Unlock()
			return f(n, req, timeout)
		},
		Notify: func(title, body string) {
			h.mu.Lock()
			h.notices = append(h.notices, body)
			h.mu.Unlock()
		},
		Report: func(id, stdout string) { h.reports <- report{id, stdout} },
	})
}

func (h *harness) next() report {
	h.t.Helper()
	select {
	case r := <-h.reports:
		return r
	case <-time.After(5 * time.Second):
		h.t.Fatal("no gate result reported")
		return report{}
	}
}

func (h *harness) noReport() {
	h.t.Helper()
	select {
	case r := <-h.reports:
		h.t.Fatalf("unexpected result %+v", r)
	case <-time.After(50 * time.Millisecond):
	}
}

func (h *harness) askCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.asks)
}

func (h *harness) ledgerExists() bool {
	_, err := os.Stat(h.path)
	return err == nil
}

// clicks answers each ask with a click after elapsed of simulated time.
func (h *harness) clicks(elapsed time.Duration, labels ...string) {
	h.answer = func(n int, _ ipc.NotifyRequest, _ time.Duration) (ipc.NotifyResult, error) {
		h.clock.Advance(elapsed)
		if n <= len(labels) {
			return ipc.NotifyResult{Delivered: true, ActionClicked: labels[n-1]}, nil
		}
		return ipc.NotifyResult{Delivered: true, ActionClicked: ActionLater}, nil
	}
}

func TestGate_YesClosesNow(t *testing.T) {
	h := newHarness(t)
	h.clicks(30*time.Second, ActionCloseNow)
	m := h.manager()
	if err := m.Begin("cmd-1", testPayload()); err != nil {
		t.Fatal(err)
	}
	r := h.next()
	if r.id != "cmd-1" || r.stdout != `{"gate":"go","reason":"close_now"}` {
		t.Fatalf("result = %+v", r)
	}
	waitIdle(t, m)
	if h.ledgerExists() {
		t.Fatal("ledger left behind after the answer was handed off")
	}
	req := h.asks[0]
	if req.Title != PromptTitle || len(req.Actions) != 2 || req.Actions[0] != ActionCloseNow || req.Actions[1] != ActionLater {
		t.Fatalf("prompt = %+v", req)
	}
	if req.TimeoutMs != 600_000 {
		t.Fatalf("TimeoutMs = %d", req.TimeoutMs)
	}
	if strings.Contains(req.Body, "last postponement") {
		t.Fatal("first prompt must not say last postponement")
	}
}

func TestGate_LaterThenIdle(t *testing.T) {
	h := newHarness(t)
	h.clicks(30*time.Second, ActionLater)
	// Busy for two hours, then idle.
	h.sessions = func(now time.Time) []sessionbroker.DetectedSession {
		if now.Before(t0.Add(2 * time.Hour)) {
			return []sessionbroker.DetectedSession{busyUser()}
		}
		return []sessionbroker.DetectedSession{idleUser()}
	}
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"idle"}` {
		t.Fatalf("result = %+v", r)
	}
	// Asked at t0, re-asked after the 60-minute postponement, then idle.
	if got := h.askCount(); got != 2 {
		t.Fatalf("asks = %d, want 2", got)
	}
}

func TestGate_TimeoutDoesNotSpendAndIdleGoes(t *testing.T) {
	h := newHarness(t)
	h.answer = func(_ int, _ ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error) {
		h.clock.Advance(timeout) // the countdown ran out
		return ipc.NotifyResult{Delivered: true}, nil
	}
	h.sessions = func(now time.Time) []sessionbroker.DetectedSession {
		if now.Before(t0.Add(30 * time.Minute)) {
			return []sessionbroker.DetectedSession{busyUser()}
		}
		return []sessionbroker.DetectedSession{idleUser()}
	}
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"idle"}` {
		t.Fatalf("result = %+v", r)
	}
	if got := h.askCount(); got != 1 {
		t.Fatalf("asks = %d, want 1", got)
	}
}

func TestGate_NobodySignedIn(t *testing.T) {
	h := newHarness(t)
	h.sessions = func(time.Time) []sessionbroker.DetectedSession {
		return []sessionbroker.DetectedSession{{Session: "0", Type: "services"}}
	}
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"nobody_signed_in"}` {
		t.Fatalf("result = %+v", r)
	}
	if h.askCount() != 0 {
		t.Fatal("asked although nobody is signed in")
	}
}

func TestGate_PostponesRunOutThenWarningThenDeadline(t *testing.T) {
	h := newHarness(t)
	h.clicks(time.Minute) // always Later
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"deadline"}` {
		t.Fatalf("result = %+v", r)
	}
	if got := h.askCount(); got != 3 {
		t.Fatalf("asks = %d, want 3 (one per postponement)", got)
	}
	for i, req := range h.asks {
		last := strings.HasSuffix(req.Body, "This is the last postponement.")
		if last != (i == 2) {
			t.Errorf("ask %d: last-postponement sentence = %v", i+1, last)
		}
	}
	if len(h.notices) != 1 || h.notices[0] != "In 5 minutes Google Chrome will close to finish updates" {
		t.Fatalf("notices = %q", h.notices)
	}
	if got := h.clock.Now(); got.Before(testPayload().DeadlineAt) {
		t.Fatalf("went at %v, before the deadline", got)
	}
}

func TestGate_NoHelperWhileSignedInWaitsForDeadline(t *testing.T) {
	h := newHarness(t) // Ask answers Delivered=false: nobody took the prompt
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"deadline"}` {
		t.Fatalf("result = %+v (a signed-in user without a helper is not nobody)", r)
	}
	if h.askCount() < 2 {
		t.Fatalf("asks = %d; a prompt that reached nobody must be retried", h.askCount())
	}
}

func TestGate_BusyHelperRetriesWithoutSpending(t *testing.T) {
	h := newHarness(t)
	h.answer = func(n int, _ ipc.NotifyRequest, _ time.Duration) (ipc.NotifyResult, error) {
		if n == 1 {
			return ipc.NotifyResult{Delivered: true}, nil // a restart prompt is open: toast, at once
		}
		h.clock.Advance(time.Minute)
		return ipc.NotifyResult{Delivered: true, ActionClicked: ActionCloseNow}, nil
	}
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != `{"gate":"go","reason":"close_now"}` {
		t.Fatalf("result = %+v", r)
	}
	if got := h.asks[1].Body; strings.Contains(got, "last postponement") {
		t.Fatal("a retry spent a postponement")
	}
}

// blockingAsk makes Ask wait until released (or forever).
func blockingAsk(h *harness) (started chan struct{}, release chan struct{}) {
	started = make(chan struct{}, 4)
	release = make(chan struct{})
	h.answer = func(int, ipc.NotifyRequest, time.Duration) (ipc.NotifyResult, error) {
		started <- struct{}{}
		<-release
		return ipc.NotifyResult{Delivered: true}, nil
	}
	return started, release
}

func TestGate_CancelDuringPrompt(t *testing.T) {
	h := newHarness(t)
	started, release := blockingAsk(h)
	defer close(release)
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	<-started
	if !m.Cancel("cmd-1") {
		t.Fatal("Cancel did not find the running gate")
	}
	if r := h.next(); r.id != "cmd-1" || r.stdout != CancelledStdout {
		t.Fatalf("result = %+v", r)
	}
	if h.ledgerExists() {
		t.Fatal("ledger left behind after cancel")
	}
	// A late redelivery of the cancelled gate answers cancelled, never asks.
	_ = m.Begin("cmd-1", testPayload())
	if r := h.next(); r.stdout != CancelledStdout {
		t.Fatalf("redelivery result = %+v", r)
	}
	if h.askCount() != 1 {
		t.Fatalf("asks = %d", h.askCount())
	}
}

func TestGate_CancelUnknownGateAnswersCancelled(t *testing.T) {
	h := newHarness(t)
	m := h.manager()
	if m.Cancel("cmd-9") {
		t.Fatal("reported a running gate that does not exist")
	}
	if r := h.next(); r.id != "cmd-9" || r.stdout != CancelledStdout {
		t.Fatalf("result = %+v", r)
	}
	// The gate arriving after its cancel does not start.
	_ = m.Begin("cmd-9", testPayload())
	if r := h.next(); r.stdout != CancelledStdout {
		t.Fatalf("result = %+v", r)
	}
	if h.askCount() != 0 {
		t.Fatal("a cancelled gate asked the user")
	}
}

func TestGate_NewGateReplacesOld(t *testing.T) {
	h := newHarness(t)
	started, release := blockingAsk(h)
	defer close(release)
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	<-started
	_ = m.Begin("cmd-2", testPayload())
	if r := h.next(); r.id != "cmd-1" || r.stdout != CancelledStdout {
		t.Fatalf("old gate result = %+v", r)
	}
	<-started
	if got := m.ActiveCommandID(); got != "cmd-2" {
		t.Fatalf("active = %q", got)
	}
	l, ok := loadLedger(h.path, "agent-1")
	if !ok || l.CommandID != "cmd-2" {
		t.Fatalf("ledger = %+v, ok=%v", l, ok)
	}
	m.Stop()
}

func TestGate_SameCommandTwiceRunsOnce(t *testing.T) {
	h := newHarness(t)
	started, release := blockingAsk(h)
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	<-started
	_ = m.Begin("cmd-1", testPayload())
	h.noReport()
	close(release)
	m.Stop()
	if h.askCount() != 1 {
		t.Fatalf("asks = %d", h.askCount())
	}
}

func TestGate_StopKeepsLedgerAndRearmResumes(t *testing.T) {
	h := newHarness(t)
	started, release := make(chan struct{}, 4), make(chan struct{})
	h.answer = func(n int, _ ipc.NotifyRequest, _ time.Duration) (ipc.NotifyResult, error) {
		if n == 1 {
			h.clock.Advance(time.Minute)
			return ipc.NotifyResult{Delivered: true, ActionClicked: ActionLater}, nil
		}
		started <- struct{}{}
		<-release
		return ipc.NotifyResult{Delivered: true}, nil
	}
	m := h.manager()
	_ = m.Begin("cmd-1", testPayload())
	<-started // the re-ask after the first postponement
	m.Stop()
	close(release)
	h.noReport()
	l, ok := loadLedger(h.path, "agent-1")
	if !ok || l.PostponesUsed != 1 || l.State != stateIdleWait {
		t.Fatalf("ledger after stop = %+v, ok=%v", l, ok)
	}

	// Restart: re-armed with the count kept; the user now closes apps.
	h2 := newHarness(t)
	h2.path = h.path
	h2.clock.t = h.clock.Now()
	h2.clicks(time.Minute, ActionCloseNow)
	m2 := h2.manager()
	m2.Rearm()
	if r := h2.next(); r.id != "cmd-1" || r.stdout != `{"gate":"go","reason":"close_now"}` {
		t.Fatalf("re-armed result = %+v", r)
	}
	if strings.Contains(h2.asks[0].Body, "last postponement") {
		t.Fatalf("re-armed prompt body = %q", h2.asks[0].Body)
	}
}

func TestGate_RearmPastDeadlineWarnsThenGoes(t *testing.T) {
	h := newHarness(t)
	l := newLedger("cmd-1", "agent-1", testPayload(), t0)
	if err := saveLedger(h.path, l); err != nil {
		t.Fatal(err)
	}
	rearmAt := t0.Add(9 * time.Hour)
	h.clock.t = rearmAt
	m := h.manager()
	m.Rearm()
	if r := h.next(); r.stdout != `{"gate":"go","reason":"deadline"}` {
		t.Fatalf("result = %+v", r)
	}
	if h.askCount() != 0 {
		t.Fatal("asked after the deadline")
	}
	if len(h.notices) != 1 {
		t.Fatalf("notices = %q, want the 5-minute warning first", h.notices)
	}
	if got := h.clock.Now(); got.Before(rearmAt.Add(warnBefore)) {
		t.Fatalf("went at %v, less than 5 minutes after the late warning", got)
	}
}

func TestGate_RearmDecidedResendsWithoutAsking(t *testing.T) {
	h := newHarness(t)
	l := newLedger("cmd-1", "agent-1", testPayload(), t0)
	l.Reason = ReasonCloseNow
	_ = saveLedger(h.path, l)
	m := h.manager()
	m.Rearm()
	if r := h.next(); r.stdout != `{"gate":"go","reason":"close_now"}` {
		t.Fatalf("result = %+v", r)
	}
	if h.askCount() != 0 {
		t.Fatal("asked again after a decision")
	}
}

func TestGate_RearmDiscardsOtherEnrollment(t *testing.T) {
	h := newHarness(t)
	_ = saveLedger(h.path, newLedger("cmd-1", "old-agent", testPayload(), t0))
	m := h.manager()
	m.Rearm()
	h.noReport()
	if h.ledgerExists() {
		t.Fatal("ledger of another enrollment was kept")
	}
	if m.ActiveCommandID() != "" {
		t.Fatal("gate re-armed for another enrollment")
	}
}

func TestGate_BeginAfterStopRefused(t *testing.T) {
	h := newHarness(t)
	m := h.manager()
	m.Stop()
	if err := m.Begin("cmd-1", testPayload()); err != ErrStopped {
		t.Fatalf("err = %v", err)
	}
}

func waitIdle(t *testing.T, m *Manager) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for m.ActiveCommandID() != "" {
		if time.Now().After(deadline) {
			t.Fatal("gate still active")
		}
		time.Sleep(time.Millisecond)
	}
}
