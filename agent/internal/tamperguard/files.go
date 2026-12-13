package tamperguard

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/atomicrename"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
)

var log = logging.L("tamperguard")

// The files below live in the agent's config directory (ProgramData\Breeze on
// Windows), whose inheritable DACL is SYSTEM + Administrators only; BUILTIN
// Users' read ACE there is not inheritable. Forging an expected-stop marker
// therefore needs an administrator, and a protected service only accepts a
// Stop from SYSTEM anyway.
const (
	stateFileName  = "tamper-protection.json"
	spoolFileName  = "tamper-events.json"
	markerPrefix   = "tamper-expected-stop-"
	maxSpoolEvents = 50

	// DefaultExpectedStopTTL covers the restart helpers: they stop the service
	// within seconds of setting the marker.
	DefaultExpectedStopTTL = 3 * time.Minute
	// UninstallExpectedStopTTL covers a Breeze self-uninstall, whose helper
	// waits, then runs msiexec /x.
	UninstallExpectedStopTTL = 30 * time.Minute
)

// Service names the lock applies to.
const (
	AgentService    = "BreezeAgent"
	WatchdogService = "BreezeWatchdog"
)

// Services is the list the lock covers, in apply order.
var Services = []string{AgentService, WatchdogService}

// dirFn and nowFn are test seams.
var (
	dirFn = config.ConfigDir
	nowFn = time.Now
)

var fileMu sync.Mutex

// uninstalling is set for the rest of this process once a Breeze-initiated
// uninstall starts: the drift tick stops, and every stop is expected.
var uninstalling atomic.Bool

// Uninstalling reports whether a Breeze-initiated uninstall is under way in
// this process.
func Uninstalling() bool { return uninstalling.Load() }

// Event is one tamper observation, as sent to POST /agents/:id/tamper-events.
type Event struct {
	Kind         string    `json:"kind"`
	OccurredAt   time.Time `json:"occurredAt"`
	SignedInUser string    `json:"signedInUser,omitempty"`
	Detail       string    `json:"detail"`
}

// Event kinds. The API's Zod enum must list the same values.
const (
	KindStopUnexpected        = "stop_unexpected"
	KindWindowsInstallerStop  = "windows_installer_stop"
	KindProcessKilled         = "process_killed"
	KindWatchdogStopped       = "watchdog_stopped"
	KindDACLAltered           = "dacl_altered"
	KindUninstallEntryAltered = "uninstall_entry_altered"
	KindStartTypeAltered      = "start_type_altered"
)

// persistedState is what survives restarts: the last value the server sent,
// and the pre-lock DACL of each service so the unlock can put it back.
type persistedState struct {
	Enabled bool              `json:"enabled"`
	PreLock map[string]string `json:"preLock,omitempty"`
	// UnlockPending is set when an unlock did not finish; the next tick
	// retries it.
	UnlockPending bool `json:"unlockPending,omitempty"`
}

func path(name string) string { return filepath.Join(dirFn(), name) }

func readJSON(name string, v any) error {
	data, err := os.ReadFile(path(name))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

func writeJSON(name string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	p := path(name)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	// atomicrename.Replace: the watchdog and the agent read these files while
	// the other writes them (see state.go for why plain rename is not enough).
	if err := atomicrename.Replace(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func loadState() persistedState {
	fileMu.Lock()
	defer fileMu.Unlock()
	var st persistedState
	if err := readJSON(stateFileName, &st); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Warn("tamper protection state unreadable; treating as off", "error", err.Error())
		return persistedState{}
	}
	return st
}

func saveState(st persistedState) {
	fileMu.Lock()
	defer fileMu.Unlock()
	if err := writeJSON(stateFileName, st); err != nil {
		log.Warn("failed to save tamper protection state", "error", err.Error())
	}
}

// Enabled reports the last tamper-protection value this device received from
// the server. Every report is gated on it, so an ordinary crash or an admin's
// sc stop on a device that is not protected never raises an alert. Readable
// from the watchdog process too.
func Enabled() bool { return loadState().Enabled }

type marker struct {
	Reason string    `json:"reason"`
	Until  time.Time `json:"until"`
}

// ExpectStop records that Breeze itself is about to stop (or kill) the named
// service, so the stop is not reported as tampering. Cheap and harmless when
// protection is off; a no-op off Windows.
func ExpectStop(service, reason string, ttl time.Duration) {
	if !platformSupported || (service != AgentService && service != WatchdogService) {
		return
	}
	fileMu.Lock()
	defer fileMu.Unlock()
	if err := writeJSON(markerPrefix+service+".json", marker{Reason: reason, Until: nowFn().Add(ttl)}); err != nil {
		log.Warn("failed to record expected service stop", "service", service, "reason", reason, "error", err.Error())
	}
}

// ConsumeExpectedStop reports (and removes) a live expected-stop marker for
// the service. An expired marker is removed and ignored.
func ConsumeExpectedStop(service string) (string, bool) {
	if uninstalling.Load() {
		return "breeze_uninstall", true
	}
	fileMu.Lock()
	defer fileMu.Unlock()
	var m marker
	name := markerPrefix + service + ".json"
	if err := readJSON(name, &m); err != nil {
		return "", false
	}
	_ = os.Remove(path(name))
	if nowFn().After(m.Until) {
		return "", false
	}
	return m.Reason, true
}

// AppendEvents adds events to the on-disk spool, which survives the process
// dying before the report is sent. The spool is capped; the oldest go first.
func AppendEvents(events ...Event) {
	if len(events) == 0 {
		return
	}
	fileMu.Lock()
	defer fileMu.Unlock()
	var spool []Event
	_ = readJSON(spoolFileName, &spool)
	spool = append(spool, events...)
	if len(spool) > maxSpoolEvents {
		spool = spool[len(spool)-maxSpoolEvents:]
	}
	if err := writeJSON(spoolFileName, spool); err != nil {
		log.Warn("failed to spool tamper events", "error", err.Error())
	}
}

// PendingEvents returns the spooled events without removing them.
func PendingEvents() []Event {
	fileMu.Lock()
	defer fileMu.Unlock()
	var spool []Event
	_ = readJSON(spoolFileName, &spool)
	return spool
}

// AckEvents removes the first n spooled events (the ones just sent).
func AckEvents(n int) {
	fileMu.Lock()
	defer fileMu.Unlock()
	var spool []Event
	_ = readJSON(spoolFileName, &spool)
	if n >= len(spool) {
		_ = os.Remove(path(spoolFileName))
		return
	}
	if err := writeJSON(spoolFileName, spool[n:]); err != nil {
		log.Warn("failed to trim tamper event spool", "error", err.Error())
	}
}

// recentEvent reports whether the spool holds an event of kind newer than
// since, so two observers of one kill (the watchdog and the restarted agent)
// do not report it twice.
func recentEvent(kind string, since time.Time) bool {
	for _, e := range PendingEvents() {
		if e.Kind == kind && e.OccurredAt.After(since) {
			return true
		}
	}
	return false
}

// expectedStopPending reports a live marker without consuming it, for an
// observer (the watchdog) that is not the one the marker is meant for.
func expectedStopPending(service string) bool {
	if uninstalling.Load() {
		return true
	}
	fileMu.Lock()
	defer fileMu.Unlock()
	var m marker
	if err := readJSON(markerPrefix+service+".json", &m); err != nil {
		return false
	}
	return !nowFn().After(m.Until)
}
