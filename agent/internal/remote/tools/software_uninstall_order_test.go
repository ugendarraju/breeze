package tools

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

const sevenZipHang = "Un.exe is waiting for input on a hidden window: '7-Zip Uninstall: Uninstall from:'"

func sevenZipEntry() windowsUninstallEntry {
	return windowsUninstallEntry{
		KeyName: "7-Zip", KeyPath: `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\7-Zip`,
		DisplayName: "7-Zip 26.06 (x64)", DisplayVersion: "26.06",
		UninstallString:      `"C:\Program Files\7-Zip\Uninstall.exe"`,
		QuietUninstallString: `"C:\Program Files\7-Zip\Uninstall.exe" /S`,
	}
}

// The laptop case: the entry declares a QuietUninstallString, so it runs first
// and winget (which ran the interactive Uninstall.exe) is never launched.
func TestUninstallWindowsOrdered_RegistryFirstWhenEveryEntryIsSilent(t *testing.T) {
	winget := &fakeUninstallEnv{available: map[string]bool{"winget": true}}
	winget.install(t, false, nil)
	reg := &fakeRegistryUninstallEnv{entries: []windowsUninstallEntry{sevenZipEntry()}, gone: map[string]bool{"7-Zip": true}}
	reg.install(t)

	if err := uninstallSoftwareWindows("7-Zip 26.06 (x64)", "26.06"); err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if len(reg.started) != 1 || reg.started[0].Args != "/S" {
		t.Fatalf("expected the QuietUninstallString to run once, got %+v", reg.started)
	}
	if len(winget.ran) != 0 {
		t.Fatalf("winget must not run, ran %v", winget.ran)
	}
}

// Registry first failed and the software is still there: winget is tried, and
// both reasons are reported.
func TestUninstallWindowsOrdered_RegistryFailureStillPresentFallsBackToWinget(t *testing.T) {
	winget := &fakeUninstallEnv{
		available: map[string]bool{"winget": true},
		responses: map[string]struct {
			output string
			err    error
		}{"winget": {output: "uninstall failed", err: errors.New("exit status 1")}},
	}
	winget.install(t, true, nil)
	// gone is empty: the registered uninstaller exits 0 but the key stays.
	reg := &fakeRegistryUninstallEnv{entries: []windowsUninstallEntry{sevenZipEntry()}}
	reg.install(t)

	err := uninstallSoftwareWindows("7-Zip 26.06 (x64)", "")
	if err == nil {
		t.Fatal("expected failure")
	}
	if len(reg.started) != 1 || len(winget.ran) != 1 {
		t.Fatalf("expected one registry run then winget, got registry %d, winget %v", len(reg.started), winget.ran)
	}
	msg := err.Error()
	if !strings.Contains(msg, "registered uninstaller:") || !strings.Contains(msg, "still present") || !strings.Contains(msg, "winget fallback:") || !strings.Contains(msg, "exit status 1") {
		t.Fatalf("error must carry both reasons, got %q", msg)
	}
}

func TestUninstallWindowsOrdered_RegistryFailureThenWingetSuccess(t *testing.T) {
	winget := &fakeUninstallEnv{
		available: map[string]bool{"winget": true},
		responses: map[string]struct {
			output string
			err    error
		}{"winget": {output: "Successfully uninstalled"}},
	}
	present := true
	winget.install(t, true, nil)
	runs := 0
	uninstallVerifyStillPresent = func(string) (bool, error) {
		runs++
		// Still present after the registry run, gone after winget.
		return present && runs == 1, nil
	}
	reg := &fakeRegistryUninstallEnv{entries: []windowsUninstallEntry{sevenZipEntry()}}
	reg.install(t)

	if err := uninstallSoftwareWindows("7-Zip 26.06 (x64)", ""); err != nil {
		t.Fatalf("expected winget to finish the job, got %v", err)
	}
	if len(winget.ran) != 1 {
		t.Fatalf("expected one winget attempt, got %v", winget.ran)
	}
}

// Nothing matched in HKLM: winget first, as before.
func TestUninstallWindowsOrdered_NoMatchRunsWingetFirst(t *testing.T) {
	winget := &fakeUninstallEnv{
		available: map[string]bool{"winget": true},
		responses: map[string]struct {
			output string
			err    error
		}{"winget": {output: "Successfully uninstalled"}},
	}
	winget.install(t, false, nil)
	reg := &fakeRegistryUninstallEnv{}
	reg.install(t)

	if err := uninstallSoftwareWindows("Some Store App", ""); err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if len(winget.ran) != 1 || len(reg.started) != 0 {
		t.Fatalf("expected winget only, got winget %v registry %d", winget.ran, len(reg.started))
	}
}

// One matched entry cannot be planned (no quiet string, no MSI code): today's
// order, and the registry reason is reported without guessing switches.
func TestUninstallWindowsOrdered_UnplannableEntryKeepsWingetFirst(t *testing.T) {
	winget := &fakeUninstallEnv{
		available: map[string]bool{"winget": true},
		responses: map[string]struct {
			output string
			err    error
		}{"winget": {output: "", err: errors.New("exit status 0x8a150014")}},
	}
	winget.install(t, true, nil)
	interactive := sevenZipEntry()
	interactive.QuietUninstallString = ""
	silent := sevenZipEntry()
	silent.KeyName = "7-Zip-x86"
	reg := &fakeRegistryUninstallEnv{entries: []windowsUninstallEntry{silent, interactive}}
	reg.install(t)

	err := uninstallSoftwareWindows("7-Zip 26.06 (x64)", "")
	if err == nil || !strings.Contains(err.Error(), "refusing to guess silent switches") || !strings.Contains(err.Error(), "0x8a150014") {
		t.Fatalf("expected winget's error plus the registry refusal, got %v", err)
	}
	if len(winget.ran) != 1 || len(reg.started) != 0 {
		t.Fatalf("expected winget first and no registry run, got winget %v registry %d", winget.ran, len(reg.started))
	}
}

// D2: a hang on the versioned winget attempt must not relaunch the uninstaller
// for the name-only attempt, and its text reaches the final error.
func TestRunUninstallAttempts_HangStopsFurtherAttempts(t *testing.T) {
	for name, stopErr := range map[string]error{
		"hang":    &hangwatch.HangError{Window: hangwatch.Window{Exe: "Un.exe", Title: "7-Zip Uninstall", Texts: []string{"Uninstall from:"}}},
		"timeout": &watchedTimeoutError{after: 10 * time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			origLookPath, origRun, origVerify := uninstallLookPath, runUninstallCommand, uninstallVerifyStillPresent
			t.Cleanup(func() {
				uninstallLookPath, runUninstallCommand, uninstallVerifyStillPresent = origLookPath, origRun, origVerify
			})
			var ran int
			uninstallLookPath = func(string) (string, error) { return `C:\winget.exe`, nil }
			// The output mentions "not found" to prove a stop is not read as a
			// provider that cannot see the package.
			runUninstallCommand = func(uninstallAttempt) ([]byte, error) {
				ran++
				return []byte("Starting package uninstall... not found"), stopErr
			}
			uninstallVerifyStillPresent = func(string) (bool, error) { return true, nil }

			err := runUninstallAttempts("7-Zip", []uninstallAttempt{
				{command: "winget", args: []string{"uninstall", "--version", "26.06"}},
				{command: "winget", args: []string{"uninstall"}},
			})
			if ran != 1 {
				t.Fatalf("expected the walk to stop after the first attempt, ran %d", ran)
			}
			if err == nil || !strings.Contains(err.Error(), stopErr.Error()) {
				t.Fatalf("the stop reason must survive, got %v", err)
			}
		})
	}
}

// The hang text also survives the registry fallback's refusal.
func TestUninstallSoftwareWindows_HangTextSurvivesRegistryRefusal(t *testing.T) {
	origLookPath, origRun, origVerify := uninstallLookPath, runUninstallCommand, uninstallVerifyStillPresent
	t.Cleanup(func() {
		uninstallLookPath, runUninstallCommand, uninstallVerifyStillPresent = origLookPath, origRun, origVerify
	})
	uninstallLookPath = func(string) (string, error) { return `C:\winget.exe`, nil }
	ran := 0
	runUninstallCommand = func(uninstallAttempt) ([]byte, error) {
		ran++
		return nil, &hangwatch.HangError{Window: hangwatch.Window{Exe: "Un.exe", Title: "7-Zip Uninstall", Texts: []string{"Uninstall from:"}}}
	}
	uninstallVerifyStillPresent = func(string) (bool, error) { return true, nil }
	interactive := sevenZipEntry()
	interactive.QuietUninstallString = ""
	reg := &fakeRegistryUninstallEnv{entries: []windowsUninstallEntry{interactive}}
	reg.install(t)

	err := uninstallSoftwareWindows("7-Zip 26.06 (x64)", "26.06")
	if err == nil || !strings.Contains(err.Error(), sevenZipHang) || !strings.Contains(err.Error(), "registry fallback:") {
		t.Fatalf("expected the hang text and the registry reason, got %v", err)
	}
	if ran != 1 {
		t.Fatalf("expected one winget launch, got %d", ran)
	}
}

// A registered uninstaller stuck on a hidden window: the wait returns at once
// with the window text, and the tree is stopped rather than released.
func TestWaitForRegistryUninstall_HangStopsTree(t *testing.T) {
	useFastRegistryUninstallTimings(t, 5*time.Second, time.Second)
	usePresence(t, func(windowsUninstallEntry) (bool, error) { return true, nil })
	proc := newFakeProcess()
	proc.hangCh = make(chan error, 1)
	proc.hangCh <- &hangwatch.HangError{Window: hangwatch.Window{Exe: "Un.exe", Title: "7-Zip Uninstall", Texts: []string{"Uninstall from:"}}}

	start := time.Now()
	err := waitForRegistryUninstall(registryUninstallPlan{Kind: registryUninstallKindQuiet, Entry: sevenZipEntry()}, proc)
	if err == nil || !strings.Contains(err.Error(), sevenZipHang) {
		t.Fatalf("expected the hang error, got %v", err)
	}
	var hang *hangwatch.HangError
	if !errors.As(err, &hang) {
		t.Fatalf("the hang must stay typed, got %T", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("the hang must end the wait promptly")
	}
	if !proc.wasKilled() || proc.wasReleased() {
		t.Fatalf("a hung tree must be stopped, not released (killed=%v released=%v)", proc.wasKilled(), proc.wasReleased())
	}
}

// A removal that succeeded releases the tree: a relaunched copy still finishing
// is left alone.
func TestWaitForRegistryUninstall_SuccessReleasesTree(t *testing.T) {
	useFastRegistryUninstallTimings(t, 5*time.Second, time.Second)
	seq := &presenceSequence{presentFor: 2}
	usePresence(t, seq.check)
	proc := newFakeProcess()
	proc.waitCh <- nil
	if err := waitForRegistryUninstall(registryUninstallPlan{Kind: registryUninstallKindQuiet}, proc); err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if !proc.wasReleased() || proc.wasKilled() {
		t.Fatalf("success must release, not kill (killed=%v released=%v)", proc.wasKilled(), proc.wasReleased())
	}
}

// The uninstaller exited 0 but its entry outlived the post-exit grace: an
// Inno/NSIS copy relaunched from %TEMP% may still be removing files, so the
// result is a failure but the tree is released, not killed mid-removal.
func TestWaitForRegistryUninstall_GraceExpiryReleasesTree(t *testing.T) {
	useFastRegistryUninstallTimings(t, 5*time.Second, 50*time.Millisecond)
	usePresence(t, func(windowsUninstallEntry) (bool, error) { return true, nil })
	proc := newFakeProcess()
	proc.waitCh <- nil
	err := waitForRegistryUninstall(registryUninstallPlan{Kind: registryUninstallKindQuiet}, proc)
	if err == nil || !strings.Contains(err.Error(), "still present") {
		t.Fatalf("expected a still-present error, got %v", err)
	}
	if !proc.wasReleased() || proc.wasKilled() {
		t.Fatalf("grace expiry must release, not kill (killed=%v released=%v)", proc.wasKilled(), proc.wasReleased())
	}
}

// A failing exit code still stops the tree.
func TestWaitForRegistryUninstall_FailureExitStopsTree(t *testing.T) {
	useFastRegistryUninstallTimings(t, 5*time.Second, time.Second)
	usePresence(t, func(windowsUninstallEntry) (bool, error) { return true, nil })
	proc := newFakeProcess()
	proc.waitCh <- fakeExitError{code: 1603}
	if err := waitForRegistryUninstall(registryUninstallPlan{Kind: registryUninstallKindQuiet}, proc); err == nil {
		t.Fatal("expected failure")
	}
	if !proc.wasKilled() || proc.wasReleased() {
		t.Fatalf("a failing exit must stop the tree (killed=%v released=%v)", proc.wasKilled(), proc.wasReleased())
	}
}
