package softwaregate

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestParsePayload(t *testing.T) {
	base := func() map[string]any {
		return map[string]any{
			"packages":   []any{map[string]any{"packageId": "p1", "name": "  Google   Chrome "}},
			"programs":   []any{"chrome.exe", ""},
			"deadlineAt": t0.Add(8 * time.Hour).Format(time.RFC3339),
		}
	}
	p, err := ParsePayload(base(), t0)
	if err != nil {
		t.Fatal(err)
	}
	if p.Packages[0].Name != "Google Chrome" || len(p.Programs) != 1 {
		t.Fatalf("names not cleaned: %+v", p)
	}
	if p.IdleMinutes != 15 || p.MaxPostpones != 3 || p.PostponeMinutes != 60 || p.AskTimeoutMinutes != 10 {
		t.Fatalf("defaults = %+v", p)
	}

	m := base()
	m["maxPostpones"] = 0
	m["askTimeoutMinutes"] = 30
	p, err = ParsePayload(m, t0)
	if err != nil || p.MaxPostpones != 0 || p.AskTimeoutMinutes != 10 {
		t.Fatalf("p = %+v err = %v (0 postpones kept, ask capped at the helper's 10 min)", p, err)
	}

	for name, mut := range map[string]func(map[string]any){
		"no deadline":      func(m map[string]any) { delete(m, "deadlineAt") },
		"bad deadline":     func(m map[string]any) { m["deadlineAt"] = "tomorrow" },
		"deadline too far": func(m map[string]any) { m["deadlineAt"] = t0.Add(30 * 24 * time.Hour).Format(time.RFC3339) },
		"no packages":      func(m map[string]any) { m["packages"] = []any{} },
		"wrong type":       func(m map[string]any) { m["idleMinutes"] = "15" },
	} {
		m := base()
		mut(m)
		if _, err := ParsePayload(m, t0); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestParseCancelPayload(t *testing.T) {
	if id, err := ParseCancelPayload(map[string]any{"gateCommandId": "abc"}); err != nil || id != "abc" {
		t.Fatalf("id = %q err = %v", id, err)
	}
	for _, v := range []any{nil, "", "../x", 42} {
		if _, err := ParseCancelPayload(map[string]any{"gateCommandId": v}); err == nil {
			t.Errorf("accepted %v", v)
		}
	}
}

func TestGoStdout(t *testing.T) {
	if got := GoStdout(ReasonIdle); got != `{"gate":"go","reason":"idle"}` {
		t.Fatalf("got %s", got)
	}
}

func TestLedgerRoundTripAndCorrupt(t *testing.T) {
	path := LedgerPath(t.TempDir())
	l := newLedger("cmd-1", "agent-1", testPayload(), t0)
	l.State, l.PostponesUsed, l.NextAskAt = stateIdleWait, 2, t0.Add(time.Hour)
	if err := saveLedger(path, l); err != nil {
		t.Fatal(err)
	}
	got, ok := loadLedger(path, "agent-1")
	if !ok || got.PostponesUsed != 2 || !got.NextAskAt.Equal(l.NextAskAt) || !got.Payload.DeadlineAt.Equal(l.Payload.DeadlineAt) {
		t.Fatalf("round trip = %+v ok=%v", got, ok)
	}
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := loadLedger(path, "agent-1"); ok {
		t.Fatal("corrupt ledger loaded")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("corrupt ledger not removed")
	}
	if _, ok := loadLedger(path, "agent-1"); ok {
		t.Fatal("missing ledger loaded")
	}
	entries, _ := os.ReadDir(strings.TrimSuffix(path, LedgerFile))
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
}
