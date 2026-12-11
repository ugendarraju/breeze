//go:build windows

package tools

import (
	"fmt"
	"log/slog"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/hangwatch"
	"github.com/breeze-rmm/agent/internal/winproc"
)

// windowsInstallerProcessTree owns one Job Object per installer run. Descendants
// of a job member join the job automatically, so terminating the job on a
// timeout reaches the real setup process that the wrapper handed the work to.
//
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE is the same kernel-enforced backstop
// sessionbroker's helper job uses (helper_job_windows.go): it guarantees the
// tree cannot outlive the agent if the agent dies mid-install. It is cleared
// again before the handle is closed on every non-timeout path — see release.
//
// The process is created CREATE_SUSPENDED (prepare) and assigned to the job
// before it is resumed (adopt), so nothing it spawns at once — a self-copy in
// %TEMP%, an Inno _iu*.tmp — can start outside the job.
//
// mu guards handle: the hang watcher, cmd.Cancel and the caller's own
// kill/release can run concurrently.
type windowsInstallerProcessTree struct {
	mu       sync.Mutex
	handle   windows.Handle
	assigned bool
}

func newInstallerProcessTree() installerProcessTree {
	handle, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		slog.Warn("installer job object unavailable; a timeout will terminate the installer only",
			"error", err.Error())
		return &windowsInstallerProcessTree{}
	}
	if err := setInstallerJobKillOnClose(handle, true); err != nil {
		_ = windows.CloseHandle(handle)
		slog.Warn("installer job object could not be configured; a timeout will terminate the installer only",
			"error", err.Error())
		return &windowsInstallerProcessTree{}
	}
	return &windowsInstallerProcessTree{handle: handle}
}

func setInstallerJobKillOnClose(handle windows.Handle, kill bool) error {
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	if kill {
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	}
	_, err := windows.SetInformationJobObject(
		handle,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	return err
}

// prepare ORs CREATE_SUSPENDED into the creation flags (never assigns: a caller
// may already have set CREATE_NO_WINDOW). adopt resumes the process on every
// path, job or no job.
func (t *windowsInstallerProcessTree) prepare(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
}

func (t *windowsInstallerProcessTree) adopt(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	pid := uint32(cmd.Process.Pid)
	t.assign(pid)
	// Resume ALWAYS, even when there is no job or assignment was denied: the
	// process was created suspended and would otherwise never run.
	if err := winproc.ResumeProcessThreads(pid); err != nil {
		t.kill(cmd)
		_ = cmd.Process.Kill()
		return fmt.Errorf("could not resume the started process: %w", err)
	}
	return nil
}

func (t *windowsInstallerProcessTree) assign(pid uint32) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.handle == 0 {
		return
	}
	// os/exec does not expose the child's handle, so it is reopened by pid.
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		slog.Warn("could not open installer process for job assignment; a timeout will terminate the installer only",
			"pid", pid, "error", err.Error())
		return
	}
	defer func() { _ = windows.CloseHandle(process) }()

	if err := windows.AssignProcessToJobObject(t.handle, process); err != nil {
		// A process already inside a job that forbids breakaway cannot join a
		// second one — the constraint sessionbroker's spawner hit on a real RDS
		// host (#2536). Degrading here costs the tree kill on timeout; failing
		// here would cost the install itself, on every such host.
		slog.Warn("installer not assigned to job object; a timeout will terminate the installer only",
			"pid", pid, "error", err.Error())
		return
	}
	t.assigned = true
}

func (t *windowsInstallerProcessTree) kill(cmd *exec.Cmd) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.handle == 0 {
		return
	}
	if err := windows.TerminateJobObject(t.handle, 1); err != nil {
		slog.Warn("failed to terminate installer job object after timeout", "error", err.Error())
	}
	_ = windows.CloseHandle(t.handle)
	t.handle = 0
}

func (t *windowsInstallerProcessTree) release() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.handle == 0 {
		return
	}
	// Clearing kill-on-close FIRST is what keeps a healthy wrapper install
	// alive: closing the handle with the flag still set would kill exactly the
	// descendants the wrapper legitimately left running, reintroducing the very
	// failure the WaitDelay work fixed. If the flag cannot be cleared, leak the
	// handle — one kernel handle on a path that should never occur — rather than
	// close it and take a good install down with it.
	if err := setInstallerJobKillOnClose(t.handle, false); err != nil {
		slog.Warn("installer job object kill-on-close could not be cleared; retaining the handle so in-flight descendants survive",
			"error", err.Error())
		t.handle = 0
		return
	}
	_ = windows.CloseHandle(t.handle)
	t.handle = 0
}

func (t *windowsInstallerProcessTree) probe() hangwatch.Probe {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.handle == 0 || !t.assigned {
		return nil
	}
	return installerTreeProbe{t}
}

// installerTreeProbe samples the job under the tree's lock (counters and
// process ids only) and enumerates windows outside it, so a slow WM_GETTEXT can
// never delay a kill.
type installerTreeProbe struct{ t *windowsInstallerProcessTree }

func (p installerTreeProbe) Sample() hangwatch.Sample {
	p.t.mu.Lock()
	if p.t.handle == 0 {
		p.t.mu.Unlock()
		return hangwatch.Sample{}
	}
	cpu, io, err := hangwatch.JobCounters(p.t.handle)
	var pids []uint32
	if err == nil {
		pids, err = hangwatch.JobPIDs(p.t.handle)
	}
	p.t.mu.Unlock()
	if err != nil {
		return hangwatch.Sample{}
	}
	return hangwatch.Sample{OK: true, CPU: cpu, IO: io, IOKnown: true, Windows: hangwatch.ListWindows(pids)}
}

func (p installerTreeProbe) Kill() error {
	p.t.kill(nil)
	return nil
}
