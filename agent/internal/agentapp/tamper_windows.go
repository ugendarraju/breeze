//go:build windows

package agentapp

// fork: tamper protection v1 wiring (internal/tamperguard). The server turns
// it on per device (heartbeat tamperProtection); everything here is a no-op
// for a device that was never protected.

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/heartbeat"
	"github.com/breeze-rmm/agent/internal/selfuninstall"
	"github.com/breeze-rmm/agent/internal/state"
	"github.com/breeze-rmm/agent/internal/tamperguard"
	"golang.org/x/sys/windows"
)

// tamperCheckInterval is the drift tick: re-read both service DACLs, start
// types and the Uninstall entry, re-apply and report what changed.
const tamperCheckInterval = 60 * time.Second

func newTamperPlatform() tamperguard.Platform {
	return &tamperguard.WindowsPlatform{ProductCodesFn: selfuninstall.InstalledAgentProducts}
}

// checkPreviousRunForTamper reports a previous run that ended without its
// stopping-state write in this boot session (killed or crashed). Must run
// before the start-up state write replaces agent.state.
func checkPreviousRunForTamper(statePath string) {
	prev, err := state.Read(statePath)
	if err != nil || prev == nil {
		return
	}
	g := tamperguard.New(newTamperPlatform(), nil)
	bootTime := time.Now().Add(-time.Duration(windows.DurationSinceBoot()))
	g.CheckPreviousRun(tamperguard.PreviousRun{
		Status:    prev.Status,
		PID:       prev.PID,
		Timestamp: prev.Timestamp,
	}, os.Getpid(), agentProcessAlive, bootTime)
}

// agentProcessAlive reports whether pid is a live breeze-agent process (a
// reused PID belonging to something else does not count).
func agentProcessAlive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil || code != 259 { // STILL_ACTIVE
		return false
	}
	buf := make([]uint16, windows.MAX_PATH)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return true // alive; image unknown — do not report
	}
	self, err := os.Executable()
	if err != nil {
		return true
	}
	return strings.EqualFold(filepath.Base(windows.UTF16ToString(buf[:size])), filepath.Base(self))
}

// startTamperGuard starts the drift tick and wires the heartbeat value, the
// sender and the watchdog supervisor's restart observer to it.
func startTamperGuard(hb *heartbeat.Heartbeat) (*tamperguard.Guard, context.CancelFunc) {
	g := tamperguard.New(newTamperPlatform(), hb.SendTamperEvents)
	tamperguard.SetActive(g)
	heartbeat.SetTamperProtectionHook(g.SetDesired)
	watchdogRestartObserver.Store(&watchdogObserver{fn: g.NoteWatchdogFound})

	ctx, cancel := context.WithCancel(context.Background())
	go g.Run(ctx, tamperCheckInterval)
	return g, cancel
}

// noteTamperStop classifies an SCM Stop (never Shutdown) before teardown;
// shutdownAgent then sends what was spooled.
func noteTamperStop(comps *agentComponents) {
	if comps == nil || comps.tamperGuard == nil {
		return
	}
	comps.tamperGuard.NoteServiceStop()
}
