package softwaregate

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

var t0 = time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)

func testPayload() Payload {
	return Payload{
		Packages:          []Package{{PackageID: "p1", Name: "Google Chrome"}},
		Programs:          []string{"Google Chrome"},
		DeadlineAt:        t0.Add(8 * time.Hour),
		IdleMinutes:       15,
		MaxPostpones:      3,
		PostponeMinutes:   60,
		AskTimeoutMinutes: 10,
	}
}

func testLedger(mut func(*Ledger)) Ledger {
	l := newLedger("cmd-1", "agent-1", testPayload(), t0)
	if mut != nil {
		mut(&l)
	}
	return l
}

func TestPlan(t *testing.T) {
	deadline := t0.Add(8 * time.Hour)
	cases := []struct {
		name   string
		ledger Ledger
		now    time.Time
		sess   sessionView
		want   actionKind
		reason string
		askMax time.Duration
	}{
		{name: "asking asks", ledger: testLedger(nil), now: t0, sess: sessBusy, want: actAsk, askMax: 10 * time.Minute},
		{name: "asking ignores idle until asked", ledger: testLedger(nil), now: t0, sess: sessIdle, want: actAsk, askMax: 10 * time.Minute},
		{name: "asking with nobody goes", ledger: testLedger(nil), now: t0, sess: sessNobody, want: actGo, reason: ReasonNobodySignedIn},
		{name: "unknown sessions never go", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait }), now: t0, sess: sessUnknown, want: actWait},
		{name: "idle_wait idle goes", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait }), now: t0, sess: sessIdle, want: actGo, reason: ReasonIdle},
		{name: "idle_wait busy waits", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait; l.NextAskAt = t0.Add(time.Hour) }), now: t0, sess: sessBusy, want: actWait},
		{name: "re-ask when due", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait; l.NextAskAt = t0; l.PostponesUsed = 1 }), now: t0, sess: sessBusy, want: actAsk, askMax: 10 * time.Minute},
		{name: "no re-ask when budget spent", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait; l.NextAskAt = t0; l.PostponesUsed = 3 }), now: t0, sess: sessBusy, want: actWait},
		{name: "retry after not shown even when budget spent", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait; l.RetryAskAt = t0; l.PostponesUsed = 3 }), now: t0, sess: sessBusy, want: actAsk, askMax: 10 * time.Minute},
		{name: "warning before deadline", ledger: testLedger(func(l *Ledger) { l.State = stateIdleWait }), now: deadline.Add(-5 * time.Minute), sess: sessBusy, want: actWarn},
		{name: "warning outranks nobody", ledger: testLedger(nil), now: deadline.Add(-4 * time.Minute), sess: sessNobody, want: actWarn},
		{name: "after warning nobody still goes", ledger: testLedger(func(l *Ledger) { l.Warned = true }), now: deadline.Add(-4 * time.Minute), sess: sessNobody, want: actGo, reason: ReasonNobodySignedIn},
		{name: "no ask after warning", ledger: testLedger(func(l *Ledger) { l.Warned = true }), now: deadline.Add(-4 * time.Minute), sess: sessBusy, want: actWait},
		{name: "ask clipped to warning", ledger: testLedger(nil), now: deadline.Add(-9 * time.Minute), sess: sessBusy, want: actAsk, askMax: 4 * time.Minute},
		{name: "no ask with under a minute before warning", ledger: testLedger(nil), now: deadline.Add(-5*time.Minute - 30*time.Second), sess: sessBusy, want: actWait},
		{name: "deadline goes", ledger: testLedger(func(l *Ledger) { l.Warned = true }), now: deadline, sess: sessBusy, want: actGo, reason: ReasonDeadline},
		{name: "past deadline warns first", ledger: testLedger(nil), now: deadline.Add(time.Hour), sess: sessUnknown, want: actWarn},
		{name: "late warning holds the run 5 minutes", ledger: testLedger(func(l *Ledger) { l.Warned = true; l.WarnedAt = deadline.Add(time.Hour) }), now: deadline.Add(time.Hour + 4*time.Minute), sess: sessBusy, want: actWait},
		{name: "late warning then goes", ledger: testLedger(func(l *Ledger) { l.Warned = true; l.WarnedAt = deadline.Add(time.Hour) }), now: deadline.Add(time.Hour + 5*time.Minute), sess: sessBusy, want: actGo, reason: ReasonDeadline},
		{name: "decided re-sends", ledger: testLedger(func(l *Ledger) { l.Reason = ReasonCloseNow }), now: t0, sess: sessBusy, want: actGo, reason: ReasonCloseNow},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l := tc.ledger
			got := plan(&l, tc.now, tc.sess)
			if got.kind != tc.want {
				t.Fatalf("kind = %v, want %v (action %+v)", got.kind, tc.want, got)
			}
			if got.reason != tc.reason {
				t.Fatalf("reason = %q, want %q", got.reason, tc.reason)
			}
			if tc.want == actAsk && got.askTimeout != tc.askMax {
				t.Fatalf("askTimeout = %v, want %v", got.askTimeout, tc.askMax)
			}
		})
	}
}

func TestApplyAnswer(t *testing.T) {
	cases := []struct {
		name        string
		used        int
		answer      answerKind
		wantReason  string
		wantUsed    int
		wantNextAsk time.Time
		wantRetry   time.Time
	}{
		{name: "yes goes now", answer: answerYes, wantReason: ReasonCloseNow},
		{name: "later spends and re-asks in an hour", answer: answerLater, wantUsed: 1, wantNextAsk: t0.Add(time.Hour)},
		{name: "last later stops asking", used: 2, answer: answerLater, wantUsed: 3},
		{name: "timeout does not spend", used: 1, answer: answerTimeout, wantUsed: 1, wantNextAsk: t0.Add(time.Hour)},
		{name: "not shown retries next tick", used: 1, answer: answerNotShown, wantUsed: 1, wantRetry: t0.Add(time.Minute)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l := testLedger(func(l *Ledger) { l.PostponesUsed = tc.used })
			reason := applyAnswer(&l, t0, tc.answer)
			if reason != tc.wantReason || l.Reason != tc.wantReason {
				t.Fatalf("reason = %q / ledger %q, want %q", reason, l.Reason, tc.wantReason)
			}
			if tc.wantReason != "" {
				return
			}
			if l.State != stateIdleWait {
				t.Fatalf("state = %q, want idle_wait", l.State)
			}
			if l.PostponesUsed != tc.wantUsed {
				t.Fatalf("postponesUsed = %d, want %d", l.PostponesUsed, tc.wantUsed)
			}
			if tc.answer != answerNotShown && !l.NextAskAt.Equal(tc.wantNextAsk) {
				t.Fatalf("nextAskAt = %v, want %v", l.NextAskAt, tc.wantNextAsk)
			}
			if !l.RetryAskAt.Equal(tc.wantRetry) {
				t.Fatalf("retryAskAt = %v, want %v", l.RetryAskAt, tc.wantRetry)
			}
		})
	}
}

func TestClassifyAnswer(t *testing.T) {
	full := 10 * time.Minute
	cases := []struct {
		name      string
		clicked   string
		delivered bool
		err       error
		elapsed   time.Duration
		want      answerKind
	}{
		{"yes", ActionCloseNow, true, nil, time.Minute, answerYes},
		{"later", ActionLater, true, nil, time.Minute, answerLater},
		{"countdown ran out", "", true, nil, full, answerTimeout},
		{"busy helper toast returns at once", "", true, nil, time.Second, answerNotShown},
		{"nobody to ask", "", false, nil, 0, answerNotShown},
		{"helper went quiet", "", false, sessionbroker.ErrCommandTimeout, full, answerNotShown},
		{"transport error even with delivered", ActionCloseNow, true, errors.New("boom"), 0, answerNotShown},
		{"unknown label is no decision", "Restart now", true, nil, full, answerTimeout},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyAnswer(tc.clicked, tc.delivered, tc.err, tc.elapsed, full); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestClassifySessions(t *testing.T) {
	idle := 15 * time.Minute
	user := func(name string, idleFor time.Duration, known bool) sessionbroker.DetectedSession {
		return sessionbroker.DetectedSession{Username: name, Type: "console", IdleFor: idleFor, IdleKnown: known}
	}
	services := sessionbroker.DetectedSession{Session: "0", Type: "services"}
	loggedOff := sessionbroker.DetectedSession{Session: "1", Type: "console"}
	cases := []struct {
		name       string
		sessions   []sessionbroker.DetectedSession
		err        error
		trustEmpty bool
		want       sessionView
	}{
		{"one idle user", []sessionbroker.DetectedSession{services, user("a", 20*time.Minute, true)}, nil, true, sessIdle},
		{"exactly at threshold is idle", []sessionbroker.DetectedSession{user("a", idle, true)}, nil, true, sessIdle},
		{"busy user", []sessionbroker.DetectedSession{user("a", time.Minute, true)}, nil, true, sessBusy},
		{"one of two busy", []sessionbroker.DetectedSession{user("a", time.Hour, true), user("b", time.Minute, true)}, nil, true, sessBusy},
		{"idle unknown counts busy", []sessionbroker.DetectedSession{user("a", time.Hour, false)}, nil, true, sessBusy},
		{"nobody signed in", []sessionbroker.DetectedSession{services, loggedOff}, nil, true, sessNobody},
		{"empty list on windows is nobody", nil, nil, true, sessNobody},
		{"empty list elsewhere is unknown", nil, nil, false, sessUnknown},
		{"list error is unknown", []sessionbroker.DetectedSession{user("a", time.Hour, true)}, errors.New("wts"), true, sessUnknown},
		{"incomplete list is unknown", nil, sessionbroker.ErrSessionListIncomplete, true, sessUnknown},
		{"unreadable user is unknown", []sessionbroker.DetectedSession{{Type: "console", UsernameUnknown: true}}, nil, true, sessUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifySessions(tc.sessions, tc.err, idle, tc.trustEmpty); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestNextWake(t *testing.T) {
	l := testLedger(func(l *Ledger) { l.State = stateIdleWait; l.NextAskAt = t0.Add(30 * time.Second) })
	if got := nextWake(&l, t0, time.Minute); !got.Equal(t0.Add(30 * time.Second)) {
		t.Fatalf("wake = %v, want next ask", got)
	}
	l = testLedger(nil)
	near := l.warnAt().Add(-10 * time.Second)
	if got := nextWake(&l, near, time.Minute); !got.Equal(l.warnAt()) {
		t.Fatalf("wake = %v, want the warning time", got)
	}
}

func TestPromptText(t *testing.T) {
	p := testPayload()
	p.Packages = append(p.Packages, Package{PackageID: "p2", Name: "Zoom"})
	p.Programs = []string{"Google Chrome", "Zoom"}
	p.DeadlineAt = time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)

	body := promptBody(p, time.UTC, t0, false)
	want := "Your IT team is updating Google Chrome and Zoom. These apps must close first: Google Chrome and Zoom. Save your work." +
		"\n\nIf you choose Later, the update runs when this computer has been idle for 15 minutes, and no later than 6:00 PM. Open apps will be closed then."
	if body != want {
		t.Fatalf("body:\n%q\nwant:\n%q", body, want)
	}
	last := promptBody(p, time.UTC, t0, true)
	if !strings.HasSuffix(last, "\n\nThis is the last postponement.") {
		t.Fatalf("last-postponement body missing its sentence: %q", last)
	}
	// Another day gets the weekday.
	if got := formatDeadline(t0.Add(20*time.Hour), time.UTC, t0); got != "Mon 6:00 AM" {
		t.Fatalf("formatDeadline = %q", got)
	}
	// The deadline is shown in the device's zone, not UTC.
	ny := time.FixedZone("EST", -5*3600)
	if got := formatDeadline(p.DeadlineAt, ny, t0); got != "1:00 PM" {
		t.Fatalf("formatDeadline in EST = %q", got)
	}
	if got := warningBody(p); got != "In 5 minutes Google Chrome and Zoom will close to finish updates" {
		t.Fatalf("warning = %q", got)
	}
	names := []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"}
	if got := joinNames(names); got != "a, b, c, d, e, f, g and 3 more" {
		t.Fatalf("joinNames = %q", got)
	}
	if got := joinNames([]string{"a", "b", "c"}); got != "a, b and c" {
		t.Fatalf("joinNames = %q", got)
	}
}

func TestIsLastPostponement(t *testing.T) {
	for used, want := range map[int]bool{0: false, 1: false, 2: true, 3: true} {
		l := testLedger(func(l *Ledger) { l.PostponesUsed = used })
		if got := isLastPostponement(&l); got != want {
			t.Errorf("used=%d: got %v, want %v", used, got, want)
		}
	}
}
