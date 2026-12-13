// Package tamperguard implements the agent's tamper protection (v1): a locked
// service DACL on BreezeAgent and BreezeWatchdog, a hidden Uninstall button,
// and reports of stops, kills and lock changes that Breeze did not make.
//
// It deters local administrators; it cannot stop a determined one (take
// ownership, kill the process, edit the registry, run msiexec /x). Those
// actions are reported instead of prevented.
package tamperguard

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// Service start types, as stored in the Services registry key.
const (
	StartAuto     uint32 = 2
	StartDisabled uint32 = 4
)

// Platform is the operating-system seam: the SCM, the registry and a few
// session queries. Tests substitute a fake.
type Platform interface {
	// ReadDACL returns the service's DACL as SDDL.
	ReadDACL(service string) (string, error)
	// WriteDACL replaces the service's DACL (DACL only; owner and SACL kept).
	WriteDACL(service, sddl string) error
	// StartType reads the service's configured start type.
	StartType(service string) (uint32, error)
	// SetAutoStart sets the service's start type back to automatic.
	SetAutoStart(service string) error
	// ProductCodes lists the installed agent MSI ProductCodes.
	ProductCodes() ([]string, error)
	// UninstallFlags reads NoRemove/NoModify on the product's Uninstall key;
	// exists is false when there is no such key.
	UninstallFlags(productCode string) (noRemove, noModify, exists bool, err error)
	// SetUninstallFlags sets (on) or deletes (off) NoRemove and NoModify.
	SetUninstallFlags(productCode string, on bool) error
	// InstallerRunning reports whether Windows Installer is executing a
	// package (the Global\_MSIExecute mutex exists).
	InstallerRunning() bool
	// ShuttingDown reports whether the system is shutting down.
	ShuttingDown() bool
	// ConsoleUser names the user signed in at the console, or "".
	ConsoleUser() string
}

// Sender delivers events to the API; nil error means the server took them.
// An error wrapping ErrRejected means the server refused the batch for good.
type Sender func(ctx context.Context, events []Event) error

// ErrRejected marks a batch the server refused as invalid (4xx other than
// auth/rate limits): retrying it would fail forever.
var ErrRejected = errors.New("tamper events rejected")

// ErrServiceNotFound marks a service that is not installed (a watchdog-less
// install); every other ReadDACL error is treated as transient.
var ErrServiceNotFound = errors.New("service not installed")

// MaxEventsPerSend matches the API's per-request limit.
const MaxEventsPerSend = 20

// Guard applies and watches the lock in the agent process.
type Guard struct {
	p    Platform
	send Sender

	mu sync.Mutex
	// desired is the last server value this run; nil until the first beat,
	// when the persisted value stands in.
	desired *bool
	// locked / flagged remember what this run already put in place, so a later
	// change is drift (reported) while the first apply after start-up or an
	// MSI upgrade is quiet.
	locked  map[string]bool
	flagged map[string]bool
	kick    chan struct{}
}

// New returns a Guard. send may be nil (events are then only spooled).
func New(p Platform, send Sender) *Guard {
	return &Guard{
		p:       p,
		send:    send,
		locked:  map[string]bool{},
		flagged: map[string]bool{},
		kick:    make(chan struct{}, 1),
	}
}

var (
	activeMu    sync.Mutex
	activeGuard *Guard
)

// SetActive registers the agent's Guard for BeginUninstall.
func SetActive(g *Guard) {
	activeMu.Lock()
	activeGuard = g
	activeMu.Unlock()
}

// SetDesired records the server's value and, when it changed, triggers an
// immediate reconcile. Called from the heartbeat response handler.
func (g *Guard) SetDesired(enabled bool) {
	g.mu.Lock()
	changed := g.desired == nil || *g.desired != enabled
	g.desired = &enabled
	g.mu.Unlock()
	if changed {
		select {
		case g.kick <- struct{}{}:
		default:
		}
	}
}

func (g *Guard) wanted() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.desired != nil {
		return *g.desired
	}
	return loadState().Enabled
}

// Reconcile brings the lock in line with enabled and returns the drift it
// found (and repaired). It never runs during a Breeze-initiated uninstall.
func (g *Guard) Reconcile(enabled bool) []Event {
	if !platformSupported || uninstalling.Load() {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	// Re-check under the lock: BeginUninstall may have run while this call
	// waited for it, and re-locking after its unlock would undo it.
	if uninstalling.Load() {
		return nil
	}
	st := loadState()
	if enabled {
		return g.lockLocked(st)
	}
	g.unlockLocked(st)
	return nil
}

func (g *Guard) lockLocked(st persistedState) []Event {
	var events []Event
	if st.PreLock == nil {
		st.PreLock = map[string]string{}
	}
	for _, svc := range Services {
		cur, err := g.p.ReadDACL(svc)
		if err != nil {
			// Not installed (a watchdog-less install) or unreadable: skip it.
			log.Debug("tamper protection: cannot read service DACL", "service", svc, "error", err.Error())
			continue
		}
		if !SameDACL(cur, ProtectedServiceSDDL) {
			if _, saved := st.PreLock[svc]; !saved {
				st.PreLock[svc] = cur
			}
			if err := g.p.WriteDACL(svc, ProtectedServiceSDDL); err != nil {
				log.Warn("tamper protection: failed to lock service", "service", svc, "error", err.Error())
				continue
			}
			if g.locked[svc] {
				events = append(events, g.event(KindDACLAltered,
					fmt.Sprintf("The %s service permissions were changed; Breeze put the lock back.", svc)))
			} else {
				log.Info("tamper protection: service locked", "service", svc)
			}
		}
		g.locked[svc] = true

		if t, err := g.p.StartType(svc); err == nil && t != StartAuto {
			if err := g.p.SetAutoStart(svc); err != nil {
				log.Warn("tamper protection: failed to restore start type", "service", svc, "error", err.Error())
			} else {
				events = append(events, g.event(KindStartTypeAltered,
					fmt.Sprintf("The %s service start type was changed to %s; Breeze set it back to automatic.", svc, startTypeName(t))))
			}
		}
	}

	codes, err := g.p.ProductCodes()
	if err != nil {
		log.Debug("tamper protection: cannot list agent products", "error", err.Error())
	}
	for _, pc := range codes {
		noRemove, noModify, exists, err := g.p.UninstallFlags(pc)
		if err != nil || !exists {
			continue
		}
		if !noRemove || !noModify {
			if err := g.p.SetUninstallFlags(pc, true); err != nil {
				log.Warn("tamper protection: failed to hide uninstall", "productCode", pc, "error", err.Error())
				continue
			}
			if g.flagged[pc] {
				events = append(events, g.event(KindUninstallEntryAltered,
					"The Breeze agent's Uninstall entry was changed to show Uninstall again; Breeze hid it again."))
			}
		}
		g.flagged[pc] = true
	}

	st.Enabled = true
	saveState(st)
	return events
}

// unlockLocked undoes the lock. It always checks both DACLs, whatever the
// state file says (a lost or unreadable state file must never leave a device
// locked after the server turned protection off), and touches the Uninstall
// entry only when this device was protected. A step that fails is retried
// on the next tick; Enabled is cleared at once so reports stop.
func (g *Guard) unlockLocked(st persistedState) {
	failed, unlocked := false, false
	for _, svc := range Services {
		cur, err := g.p.ReadDACL(svc)
		if err != nil {
			if !errors.Is(err, ErrServiceNotFound) {
				failed = true
			}
			continue
		}
		// Only undo our own lock: a DACL someone else customised stays.
		if !SameDACL(cur, ProtectedServiceSDDL) {
			continue
		}
		restore := st.PreLock[svc]
		if restore == "" || SameDACL(restore, ProtectedServiceSDDL) {
			restore = DefaultServiceSDDL
		}
		if err := g.p.WriteDACL(svc, restore); err != nil {
			log.Warn("tamper protection: failed to unlock service", "service", svc, "error", err.Error())
			failed = true
			continue
		}
		unlocked = true
		log.Info("tamper protection: service unlocked", "service", svc)
	}
	wasProtected := st.Enabled || len(st.PreLock) > 0 || st.UnlockPending
	if wasProtected || unlocked {
		codes, err := g.p.ProductCodes()
		if err != nil {
			failed = true
		}
		for _, pc := range codes {
			_, _, exists, err := g.p.UninstallFlags(pc)
			if err != nil {
				failed = true
				continue
			}
			if !exists {
				continue
			}
			if err := g.p.SetUninstallFlags(pc, false); err != nil {
				log.Warn("tamper protection: failed to show uninstall", "productCode", pc, "error", err.Error())
				failed = true
			}
		}
	}
	g.locked = map[string]bool{}
	g.flagged = map[string]bool{}
	// A device that was never protected never enters UnlockPending: the
	// DACL loop above re-reads every tick anyway.
	if failed && (wasProtected || unlocked) {
		saveState(persistedState{PreLock: st.PreLock, UnlockPending: true})
		return
	}
	if wasProtected {
		saveState(persistedState{})
	}
}

func startTypeName(t uint32) string {
	switch t {
	case 0:
		return "boot"
	case 1:
		return "system"
	case 3:
		return "manual"
	case StartDisabled:
		return "disabled"
	}
	return fmt.Sprintf("%d", t)
}

func (g *Guard) event(kind, detail string) Event {
	return Event{Kind: kind, OccurredAt: nowFn().UTC(), SignedInUser: g.p.ConsoleUser(), Detail: detail}
}

// Run reconciles every interval (and whenever SetDesired changes the value),
// spools what it finds and sends the spool. Returns when ctx ends.
func (g *Guard) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		AppendEvents(g.Reconcile(g.wanted())...)
		g.Flush(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-g.kick:
		}
	}
}

// Flush sends the spooled events once. Safe to call from the shutdown path.
func (g *Guard) Flush(ctx context.Context) {
	if g.send == nil {
		return
	}
	pending := PendingEvents()
	if len(pending) == 0 {
		return
	}
	if len(pending) > MaxEventsPerSend {
		pending = pending[:MaxEventsPerSend] // the rest go on the next tick
	}
	if err := g.send(ctx, pending); err != nil {
		if errors.Is(err, ErrRejected) {
			// The server will never take this batch; drop it so it cannot
			// jam the spool.
			log.Warn("tamper events rejected by the server; dropped", "count", len(pending), "error", err.Error())
			AckEvents(len(pending))
			return
		}
		log.Warn("tamper events not sent; kept for the next try", "count", len(pending), "error", err.Error())
		return
	}
	AckEvents(len(pending))
}

// NoteServiceStop classifies an SCM Stop control the agent service received
// (never called for system shutdown) and spools a report when it is neither
// Breeze's own stop nor a shutdown. Returns true when something was spooled.
func (g *Guard) NoteServiceStop() bool {
	if !platformSupported {
		return false
	}
	if reason, ok := ConsumeExpectedStop(AgentService); ok {
		log.Info("service stop expected", "reason", reason)
		return false
	}
	if !loadState().Enabled || g.p.ShuttingDown() {
		return false
	}
	if g.p.InstallerRunning() {
		AppendEvents(g.event(KindWindowsInstallerStop,
			"Windows Installer stopped the Breeze agent service (msiexec run on the device); the agent may be being removed."))
		return true
	}
	AppendEvents(g.event(KindStopUnexpected,
		"The Breeze agent service was stopped by something other than Breeze or a system shutdown."))
	return true
}

// NoteWatchdogFound is called by the agent's watchdog supervisor when it finds
// BreezeWatchdog stopped and restarts it.
func (g *Guard) NoteWatchdogFound(state string) {
	if uninstalling.Load() || !loadState().Enabled || g.p.ShuttingDown() {
		return
	}
	if _, ok := ConsumeExpectedStop(WatchdogService); ok {
		return
	}
	AppendEvents(g.event(KindWatchdogStopped,
		fmt.Sprintf("The Breeze watchdog service was found %s; the agent restarted it.", strings.ToLower(state))))
}

// PreviousRun describes the agent.state the last run left behind.
type PreviousRun struct {
	Status    string
	PID       int
	Timestamp time.Time
}

// CheckPreviousRun spools process_killed when the last run ended without its
// stopping-state write in this boot session: the process was killed (or
// crashed). Called at start-up before the new state is written.
func (g *Guard) CheckPreviousRun(prev PreviousRun, curPID int, pidAlive func(int) bool, bootTime time.Time) bool {
	if !loadState().Enabled {
		return false
	}
	if prev.Status != "running" && prev.Status != "starting" {
		return false
	}
	if prev.PID <= 0 || prev.PID == curPID || pidAlive(prev.PID) {
		return false
	}
	// The state was written before this boot: power loss or a hard reset, not
	// a kill.
	if bootTime.IsZero() || !bootTime.Before(prev.Timestamp) {
		return false
	}
	if _, ok := ConsumeExpectedStop(AgentService); ok {
		return false
	}
	if recentEvent(KindProcessKilled, nowFn().Add(-5*time.Minute)) {
		return false // the watchdog already reported this one
	}
	AppendEvents(g.event(KindProcessKilled,
		fmt.Sprintf("The Breeze agent process (PID %d) ended without stopping (killed or crashed); it was restarted.", prev.PID)))
	return true
}

// BeginUninstall prepares a Breeze-initiated uninstall: every later stop in
// this process is expected, the watchdog is told its stop is expected, the
// drift tick stops, and the lock and the hidden Uninstall button are undone.
// EndUninstall reverses the flag when the hand-off fails.
func BeginUninstall() {
	ExpectStop(AgentService, "breeze_uninstall", UninstallExpectedStopTTL)
	ExpectStop(WatchdogService, "breeze_uninstall", UninstallExpectedStopTTL)
	// Set before the unlock so a drift tick cannot re-lock after it.
	uninstalling.Store(true)
	activeMu.Lock()
	g := activeGuard
	activeMu.Unlock()
	if g != nil {
		g.mu.Lock()
		g.unlockLocked(loadState())
		g.mu.Unlock()
	}
}

// EndUninstall is called when a Breeze-initiated uninstall did not hand off;
// the next tick re-applies the lock if the server still wants it.
func EndUninstall() { uninstalling.Store(false) }

// NoteAgentGoneByWatchdog is called by the watchdog when it finds the agent
// process gone. status is the agent.state status the watchdog read this tick:
// every graceful stop (SCM Stop, Shutdown, Breeze's own update or restart)
// writes "stopping" before the process exits, and the agent has already
// consumed its expected-stop marker by then, so only a process that died
// while "running" or "starting" counts as a kill. It spools process_killed
// unless Breeze stopped the agent itself; the restarted agent's
// CheckPreviousRun then skips its own report.
func NoteAgentGoneByWatchdog(p Platform, pid int, status string) {
	if status != "running" && status != "starting" {
		return
	}
	if !platformSupported || !Enabled() || p.ShuttingDown() || expectedStopPending(AgentService) {
		return
	}
	if recentEvent(KindProcessKilled, nowFn().Add(-5*time.Minute)) {
		return
	}
	AppendEvents(Event{
		Kind:         KindProcessKilled,
		OccurredAt:   nowFn().UTC(),
		SignedInUser: p.ConsoleUser(),
		Detail:       fmt.Sprintf("The Breeze watchdog found the agent process (PID %d) gone (killed or crashed) and is restarting it.", pid),
	})
}
