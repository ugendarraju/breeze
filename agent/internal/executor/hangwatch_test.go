package executor

import (
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

func TestScriptHangWatchWanted(t *testing.T) {
	cases := []struct {
		name      string
		script    ScriptExecution
		contained bool
		jobValid  bool
		want      bool
	}{
		{"opted in, system default", ScriptExecution{HangWatch: true}, true, true, true},
		{"opted in, runAs system", ScriptExecution{HangWatch: true, RunAs: "System"}, true, true, true},
		{"not opted in", ScriptExecution{RunAs: "system"}, true, true, false},
		{"user context", ScriptExecution{HangWatch: true, RunAs: "user"}, true, true, false},
		{"elevated user helper", ScriptExecution{HangWatch: true, RunAs: "elevated"}, true, true, false},
		{"uncontained (RDS)", ScriptExecution{HangWatch: true}, false, true, false},
		{"no job", ScriptExecution{HangWatch: true}, true, false, false},
	}
	for _, c := range cases {
		if got := scriptHangWatchWanted(c.script, c.contained, c.jobValid); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestApplyScriptHangIsAFailureNotATimeout(t *testing.T) {
	h := &hangwatch.HangError{Window: hangwatch.Window{Exe: "Linphone-6.2.5-win64.exe", Title: "Linphone Setup", Texts: []string{"Close Linphone first"}}}
	result := &ScriptResult{ExitCode: 1, Stderr: "partial"}
	applyScriptHang(result, h)
	if result.ExitCode != -1 || result.Error != h.Error() {
		t.Fatalf("unexpected result %+v", result)
	}
	if !strings.HasSuffix(result.Stderr, "partial\n"+h.Error()) {
		t.Fatalf("stderr must carry the hang text, got %q", result.Stderr)
	}
	if !result.HungOnWindow {
		t.Fatal("a hang must be flagged so the heartbeat reports it as failed")
	}
}

func TestJobDrainGraceOutlastsTheHangWatch(t *testing.T) {
	// A leftover sitting on a hidden dialog is only stopped if the hang watch
	// can reach a verdict before the drain's grace releases it.
	l := hangwatch.DefaultLimits
	if min := l.IdleAfter + 3*l.Sample; jobDrainGrace < min {
		t.Fatalf("jobDrainGrace = %s, want at least %s", jobDrainGrace, min)
	}
}
