package tools

import (
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

func useFakeUpdateRunner(t *testing.T, run func(updateAttempt) ([]byte, error)) {
	t.Helper()
	origLook, origRun := updateLookPath, runUpdateCommand
	t.Cleanup(func() { updateLookPath, runUpdateCommand = origLook, origRun })
	updateLookPath = func(string) (string, error) { return `C:\winget.exe`, nil }
	runUpdateCommand = run
}

// D2: the Linphone case. A hang (or timeout) on the first winget attempt must
// not relaunch the installer through the four remaining selectors.
func TestRunUpdateAttempts_HangOrTimeoutStopsFurtherAttempts(t *testing.T) {
	hang := &hangwatch.HangError{Window: hangwatch.Window{Exe: "Linphone-6.2.5-win64.exe", Title: "Linphone Setup", Texts: []string{"Linphone is running"}}}
	for name, stopErr := range map[string]error{"hang": hang, "timeout": &watchedTimeoutError{after: 30 * time.Minute}} {
		t.Run(name, func(t *testing.T) {
			ran := 0
			useFakeUpdateRunner(t, func(updateAttempt) ([]byte, error) {
				ran++
				return []byte("Successfully uninstalled\nStarting package install..."), stopErr
			})
			err := runUpdateAttempts("Linphone", buildWindowsUpdateAttempts("winget", "Linphone", "6.2.5", "BelledonneCommunications.Linphone"))
			if ran != 1 {
				t.Fatalf("expected one attempt, ran %d", ran)
			}
			if err == nil || !strings.Contains(err.Error(), stopErr.Error()) {
				t.Fatalf("the stop reason must survive into the error, got %v", err)
			}
		})
	}
}

func TestRunUpdateAttempts_NoUpgradeStillSuccess(t *testing.T) {
	useFakeUpdateRunner(t, func(updateAttempt) ([]byte, error) {
		return []byte("No available upgrade found."), errExit1{}
	})
	if err := runUpdateAttempts("Foo", []updateAttempt{{command: "winget", args: []string{"upgrade"}}}); err != nil {
		t.Fatalf("expected success-equivalent, got %v", err)
	}
}

func TestRunUpdateAttempts_PlainFailureTriesNext(t *testing.T) {
	ran := 0
	useFakeUpdateRunner(t, func(updateAttempt) ([]byte, error) {
		ran++
		return []byte("boom"), errExit1{}
	})
	if err := runUpdateAttempts("Foo", []updateAttempt{{command: "winget"}, {command: "winget"}}); err == nil {
		t.Fatal("expected failure")
	}
	if ran != 2 {
		t.Fatalf("an ordinary failure still tries the next attempt, ran %d", ran)
	}
}

type errExit1 struct{}

func (errExit1) Error() string { return "exit status 1" }
