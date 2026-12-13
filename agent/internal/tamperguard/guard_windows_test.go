//go:build windows

package tamperguard

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"
)

type fakePlatform struct {
	dacl       map[string]string
	start      map[string]uint32
	codes      []string
	flags      map[string][2]bool
	installer  bool
	shutdown   bool
	writeCalls int
}

func newFake() *fakePlatform {
	return &fakePlatform{
		dacl:  map[string]string{AgentService: DefaultServiceSDDL, WatchdogService: DefaultServiceSDDL},
		start: map[string]uint32{AgentService: StartAuto, WatchdogService: StartAuto},
		codes: []string{"{PC}"},
		flags: map[string][2]bool{"{PC}": {false, false}},
	}
}

func (f *fakePlatform) ReadDACL(s string) (string, error) {
	d, ok := f.dacl[s]
	if !ok {
		return "", ErrServiceNotFound
	}
	return d, nil
}
func (f *fakePlatform) WriteDACL(s, d string) error { f.writeCalls++; f.dacl[s] = d; return nil }
func (f *fakePlatform) StartType(s string) (uint32, error) {
	return f.start[s], nil
}
func (f *fakePlatform) SetAutoStart(s string) error     { f.start[s] = StartAuto; return nil }
func (f *fakePlatform) ProductCodes() ([]string, error) { return f.codes, nil }
func (f *fakePlatform) UninstallFlags(pc string) (bool, bool, bool, error) {
	v, ok := f.flags[pc]
	return v[0], v[1], ok, nil
}
func (f *fakePlatform) SetUninstallFlags(pc string, on bool) error {
	f.flags[pc] = [2]bool{on, on}
	return nil
}
func (f *fakePlatform) InstallerRunning() bool { return f.installer }
func (f *fakePlatform) ShuttingDown() bool     { return f.shutdown }
func (f *fakePlatform) ConsoleUser() string    { return `PC-01\alice` }

func useTempDir(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	oldDir := dirFn
	dirFn = func() string { return dir }
	uninstalling.Store(false)
	t.Cleanup(func() { dirFn = oldDir; uninstalling.Store(false) })
}

func kinds(events []Event) []string {
	var out []string
	for _, e := range events {
		out = append(out, e.Kind)
	}
	return out
}

func TestFirstLockIsQuietAndSavesPreLockCopy(t *testing.T) {
	useTempDir(t)
	f := newFake()
	custom := "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)"
	f.dacl[WatchdogService] = custom
	g := New(f, nil)

	if ev := g.Reconcile(true); len(ev) != 0 {
		t.Fatalf("first lock must be quiet, got %v", kinds(ev))
	}
	for _, s := range Services {
		if !SameDACL(f.dacl[s], ProtectedServiceSDDL) {
			t.Fatalf("%s not locked: %s", s, f.dacl[s])
		}
	}
	if f.flags["{PC}"] != [2]bool{true, true} {
		t.Fatal("NoRemove/NoModify not set")
	}
	if !Enabled() {
		t.Fatal("enabled not persisted")
	}
	// A second pass with nothing changed writes nothing and reports nothing.
	f.writeCalls = 0
	if ev := g.Reconcile(true); len(ev) != 0 || f.writeCalls != 0 {
		t.Fatalf("steady state must be a no-op, events=%v writes=%d", kinds(ev), f.writeCalls)
	}

	// Unlock restores the pre-lock copy, not the default.
	g.Reconcile(false)
	if f.dacl[WatchdogService] != custom {
		t.Fatalf("watchdog not restored to its pre-lock DACL: %s", f.dacl[WatchdogService])
	}
	if !SameDACL(f.dacl[AgentService], DefaultServiceSDDL) {
		t.Fatalf("agent not restored: %s", f.dacl[AgentService])
	}
	if f.flags["{PC}"] != [2]bool{false, false} {
		t.Fatal("uninstall flags not removed")
	}
	if Enabled() {
		t.Fatal("disabled not persisted")
	}
}

func TestDriftIsRepairedAndReported(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)

	f.dacl[AgentService] = DefaultServiceSDDL // sc sdset
	f.flags["{PC}"] = [2]bool{false, true}    // NoRemove deleted
	f.start[WatchdogService] = StartDisabled  // Start=4
	got := kinds(g.Reconcile(true))
	want := map[string]bool{KindDACLAltered: true, KindUninstallEntryAltered: true, KindStartTypeAltered: true}
	if len(got) != 3 {
		t.Fatalf("want 3 events, got %v", got)
	}
	for _, k := range got {
		if !want[k] {
			t.Fatalf("unexpected event %s", k)
		}
	}
	if !SameDACL(f.dacl[AgentService], ProtectedServiceSDDL) || f.start[WatchdogService] != StartAuto || f.flags["{PC}"] != [2]bool{true, true} {
		t.Fatal("drift not repaired")
	}
}

func TestNewProductCodeAfterUpgradeIsQuiet(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)
	f.codes = []string{"{NEW}"}
	f.flags["{NEW}"] = [2]bool{false, false}
	if ev := g.Reconcile(true); len(ev) != 0 {
		t.Fatalf("a new ProductCode after an upgrade is not tampering: %v", kinds(ev))
	}
	if f.flags["{NEW}"] != [2]bool{true, true} {
		t.Fatal("new product entry not hidden")
	}
}

func TestUnlockLeavesForeignDACLAlone(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)
	foreign := "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)"
	f.dacl[AgentService] = foreign
	g.Reconcile(false)
	if f.dacl[AgentService] != foreign {
		t.Fatal("unlock must only undo its own lock")
	}
}

func TestDisabledNeverLockedIsNoOp(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(false)
	if f.writeCalls != 0 {
		t.Fatal("unlock without a prior lock must not write")
	}
}

func TestServiceStopClassification(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)

	// Not protected: never reported.
	if g.NoteServiceStop() {
		t.Fatal("stop reported while protection is off")
	}
	g.Reconcile(true)

	ExpectStop(AgentService, "agent_update", DefaultExpectedStopTTL)
	if g.NoteServiceStop() {
		t.Fatal("expected stop reported")
	}
	if g.NoteServiceStop() == false {
		t.Fatal("a marker is single-use; the next unexpected stop must report")
	}
	f.installer = true
	g.NoteServiceStop()
	f.installer = false
	f.shutdown = true
	if g.NoteServiceStop() {
		t.Fatal("system shutdown reported")
	}
	got := kinds(PendingEvents())
	if len(got) != 2 || got[0] != KindStopUnexpected || got[1] != KindWindowsInstallerStop {
		t.Fatalf("spool = %v", got)
	}
	if PendingEvents()[0].SignedInUser != `PC-01\alice` {
		t.Fatal("signed-in user missing")
	}
}

func TestExpiredMarkerIsIgnored(t *testing.T) {
	useTempDir(t)
	g := New(newFake(), nil)
	g.Reconcile(true)
	start := time.Now()
	nowFn = func() time.Time { return start }
	defer func() { nowFn = time.Now }()
	ExpectStop(AgentService, "agent_update", time.Minute)
	nowFn = func() time.Time { return start.Add(2 * time.Minute) }
	if !g.NoteServiceStop() {
		t.Fatal("an expired marker must not excuse a stop")
	}
}

func TestUninstallSuppressesEverything(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	SetActive(g)
	defer SetActive(nil)
	g.Reconcile(true)
	BeginUninstall()
	if !SameDACL(f.dacl[AgentService], DefaultServiceSDDL) || f.flags["{PC}"] != [2]bool{false, false} {
		t.Fatal("uninstall must undo the lock and show Uninstall again")
	}
	f.dacl[AgentService] = "D:(A;;CC;;;SY)"
	if ev := g.Reconcile(true); ev != nil || f.dacl[AgentService] != "D:(A;;CC;;;SY)" {
		t.Fatal("no reconcile during uninstall")
	}
	if g.NoteServiceStop() {
		t.Fatal("uninstall stop reported")
	}
	g.NoteWatchdogFound("Stopped")
	if len(PendingEvents()) != 0 {
		t.Fatal("watchdog stop during uninstall reported")
	}
	EndUninstall()
}

func TestCheckPreviousRun(t *testing.T) {
	useTempDir(t)
	g := New(newFake(), nil)
	boot := time.Now().Add(-time.Hour)
	dead := func(int) bool { return false }
	prev := PreviousRun{Status: "running", PID: 100, Timestamp: time.Now().Add(-time.Minute)}

	if g.CheckPreviousRun(prev, 200, dead, boot) {
		t.Fatal("reported while protection is off")
	}
	g.Reconcile(true)
	if g.CheckPreviousRun(PreviousRun{Status: "stopping", PID: 100, Timestamp: prev.Timestamp}, 200, dead, boot) {
		t.Fatal("a clean stop is not a kill")
	}
	if g.CheckPreviousRun(PreviousRun{Status: "running", PID: 100, Timestamp: boot.Add(-time.Minute)}, 200, dead, boot) {
		t.Fatal("state from before this boot is power loss, not a kill")
	}
	ExpectStop(AgentService, "watchdog_recovery", DefaultExpectedStopTTL)
	if g.CheckPreviousRun(prev, 200, dead, boot) {
		t.Fatal("watchdog's own terminate reported")
	}
	if !g.CheckPreviousRun(prev, 200, dead, boot) {
		t.Fatal("kill not reported")
	}
	if g.CheckPreviousRun(prev, 200, dead, boot) {
		t.Fatal("one kill must be reported once")
	}
}

func TestWatchdogNoteDedupesWithAgent(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)
	NoteAgentGoneByWatchdog(f, 100, "running")
	prev := PreviousRun{Status: "running", PID: 100, Timestamp: time.Now().Add(-time.Minute)}
	if g.CheckPreviousRun(prev, 200, func(int) bool { return false }, time.Now().Add(-time.Hour)) {
		t.Fatal("agent re-reported the watchdog's observation")
	}
	if n := len(PendingEvents()); n != 1 {
		t.Fatalf("want 1 event, got %d", n)
	}
}

func TestFlushAcksOnlyOnSuccess(t *testing.T) {
	useTempDir(t)
	fail := true
	var sent int
	g := New(newFake(), func(_ context.Context, ev []Event) error {
		if fail {
			return errors.New("offline")
		}
		sent += len(ev)
		return nil
	})
	AppendEvents(Event{Kind: KindStopUnexpected}, Event{Kind: KindDACLAltered})
	g.Flush(context.Background())
	if len(PendingEvents()) != 2 {
		t.Fatal("failed send must keep the spool")
	}
	fail = false
	g.Flush(context.Background())
	if sent != 2 || len(PendingEvents()) != 0 {
		t.Fatalf("sent=%d pending=%d", sent, len(PendingEvents()))
	}
}

func TestSpoolIsCapped(t *testing.T) {
	useTempDir(t)
	for i := 0; i < maxSpoolEvents+10; i++ {
		AppendEvents(Event{Kind: KindDACLAltered})
	}
	if n := len(PendingEvents()); n != maxSpoolEvents {
		t.Fatalf("spool len %d", n)
	}
}

func TestFlushSendsAtMostTheAPILimit(t *testing.T) {
	useTempDir(t)
	var batches []int
	g := New(newFake(), func(_ context.Context, ev []Event) error {
		batches = append(batches, len(ev))
		return nil
	})
	for i := 0; i < 25; i++ {
		AppendEvents(Event{Kind: KindDACLAltered})
	}
	g.Flush(context.Background())
	g.Flush(context.Background())
	if len(batches) != 2 || batches[0] != MaxEventsPerSend || batches[1] != 5 || len(PendingEvents()) != 0 {
		t.Fatalf("batches=%v pending=%d", batches, len(PendingEvents()))
	}
}

func TestRejectedBatchIsDropped(t *testing.T) {
	useTempDir(t)
	g := New(newFake(), func(context.Context, []Event) error {
		return fmt.Errorf("400: %w", ErrRejected)
	})
	AppendEvents(Event{Kind: KindDACLAltered})
	g.Flush(context.Background())
	if len(PendingEvents()) != 0 {
		t.Fatal("a rejected batch must not jam the spool")
	}
}

// A graceful stop (self-update, restart, Breeze's Services tool, shutdown)
// writes "stopping" and the agent consumes its marker on the SCM Stop; the
// watchdog then finds the PID gone and must not call it a kill.
func TestWatchdogIgnoresGracefulStop(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)
	ExpectStop(AgentService, "agent_update", DefaultExpectedStopTTL)
	if g.NoteServiceStop() {
		t.Fatal("expected stop reported")
	}
	for _, st := range []string{"stopping", "stopped"} {
		NoteAgentGoneByWatchdog(f, 100, st)
	}
	if n := len(PendingEvents()); n != 0 {
		t.Fatalf("graceful stop reported as a kill: %v", kinds(PendingEvents()))
	}
	NoteAgentGoneByWatchdog(f, 100, "running")
	if got := kinds(PendingEvents()); len(got) != 1 || got[0] != KindProcessKilled {
		t.Fatalf("kill while running not reported: %v", got)
	}
}

// A lost state file must not leave a locked device locked after the server
// turned protection off.
func TestUnlockWithoutStateFileStillUnlocks(t *testing.T) {
	useTempDir(t)
	f := newFake()
	g := New(f, nil)
	g.Reconcile(true)
	saveState(persistedState{}) // state file lost or reset
	g2 := New(f, nil)
	g2.Reconcile(false)
	for _, s := range Services {
		if !SameDACL(f.dacl[s], DefaultServiceSDDL) {
			t.Fatalf("%s left locked: %s", s, f.dacl[s])
		}
	}
	if f.flags["{PC}"] != [2]bool{false, false} {
		t.Fatal("uninstall flags not cleared after unlocking a DACL")
	}
}

type failingWritePlatform struct {
	*fakePlatform
	failWrites bool
}

func (f *failingWritePlatform) WriteDACL(s, d string) error {
	if f.failWrites {
		return errors.New("access denied")
	}
	return f.fakePlatform.WriteDACL(s, d)
}

// A failed unlock stops reports at once and is retried on the next tick.
func TestFailedUnlockIsRetried(t *testing.T) {
	useTempDir(t)
	f := &failingWritePlatform{fakePlatform: newFake()}
	g := New(f, nil)
	g.Reconcile(true)
	f.failWrites = true
	g.Reconcile(false)
	if Enabled() {
		t.Fatal("reports must stop as soon as the server turns protection off")
	}
	if !SameDACL(f.dacl[AgentService], ProtectedServiceSDDL) {
		t.Fatal("test setup: write should have failed")
	}
	f.failWrites = false
	g.Reconcile(false)
	for _, s := range Services {
		if !SameDACL(f.dacl[s], DefaultServiceSDDL) {
			t.Fatalf("%s not unlocked on retry: %s", s, f.dacl[s])
		}
	}
	if loadState().UnlockPending {
		t.Fatal("pending flag not cleared after a successful retry")
	}
}

type readErrorPlatform struct {
	*fakePlatform
	flagCalls int
}

func (f *readErrorPlatform) ReadDACL(string) (string, error) { return "", errors.New("transient") }
func (f *readErrorPlatform) SetUninstallFlags(pc string, on bool) error {
	f.flagCalls++
	return f.fakePlatform.SetUninstallFlags(pc, on)
}

// A read error on a device that was never protected must not make it look
// protected (no state file, no Uninstall entry writes every tick).
func TestReadErrorOnNeverProtectedDeviceIsQuiet(t *testing.T) {
	useTempDir(t)
	f := &readErrorPlatform{fakePlatform: newFake()}
	g := New(f, nil)
	g.Reconcile(false)
	g.Reconcile(false)
	if f.flagCalls != 0 {
		t.Fatalf("uninstall flags touched %d times", f.flagCalls)
	}
	if _, err := os.Stat(path(stateFileName)); !os.IsNotExist(err) {
		t.Fatalf("state file written for a never-protected device: %v", err)
	}
}

// GetNamedSecurityInfo on a service that does not exist must map to
// ErrServiceNotFound, or a watchdog-less install would count as a failed
// unlock.
func TestWindowsReadDACLMissingServiceIsNotFound(t *testing.T) {
	const name = "BreezeTamperGuardNoSuchService"
	_, err := (&WindowsPlatform{}).ReadDACL(name)
	if !errors.Is(err, ErrServiceNotFound) {
		t.Fatalf("missing service error = %v, want ErrServiceNotFound", err)
	}
}
