package executor

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// This file carries the PORTABLE half of Windows Job Object containment
// (#3525, spec OD4-B): the primitive interface, the launch sequence and the
// hard-kill. It deliberately has no build tag so the call-order contract test
// (job_contract_test.go) runs in the Linux `test-agent` job too — the Windows
// CI job is a much thinner safety net (`internal/heartbeat` is on its known-red
// exclusion list, #2523, which is why this lives in internal/executor).
//
// The native syscalls live in job_windows.go; on every other platform the
// primitives are never constructed and containment is the process group
// instead (tree_kill_unix.go).

// jobObjectLimitKillOnJobClose is JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. With it
// set, closing the last handle to the job terminates every process still in it,
// so an agent crash cannot strand a script's children.
const jobObjectLimitKillOnJobClose uint32 = 0x00002000

// jobHandle is an opaque Windows Job Object handle. The zero value means "no
// job" — checked with valid().
//
// A bare uintptr rather than a windows.Handle so this file stays portable:
// windows.Handle IS a uintptr, so job_windows.go converts back losslessly.
type jobHandle struct {
	handle uintptr
}

func (j jobHandle) valid() bool { return j.handle != 0 }

// suspendedProcess is a process created with CREATE_SUSPENDED that has not been
// resumed yet. It exists only between CreateProcessSuspended and Resume.
type suspendedProcess struct {
	pid int
	cmd *exec.Cmd
}

// launchSpec describes the process launchContained should create. Cmd carries
// the fully configured *exec.Cmd (env, dirs, pipes, CREATE_NO_WINDOW); Path is
// kept separately so the contract test can exercise the ordering without a real
// command.
type launchSpec struct {
	Path string
	Cmd  *exec.Cmd
}

// windowsJobPrimitives is the Win32 surface launchContained needs. Faked in
// job_contract_test.go, implemented natively in job_windows.go.
type windowsJobPrimitives interface {
	CreateProcessSuspended(spec launchSpec) (suspendedProcess, error)
	CreateJob() (jobHandle, error)
	SetJobLimits(job jobHandle, flags uint32) error
	AssignProcess(job jobHandle, process suspendedProcess) error
	Resume(process suspendedProcess) error
	TerminateJob(job jobHandle) error
	// SetJobLimits doubles as the clear: releaseContainment calls it with 0
	// before CloseJob, and that ORDER is the whole point (see releaseContainment).
	CloseJob(job jobHandle) error
}

// launchContained implements OD4-B: CREATE_SUSPENDED -> CreateJobObject ->
// KILL_ON_JOB_CLOSE -> AssignProcessToJobObject -> ResumeThread, recording the
// result on running.
//
// Assignment AFTER Start() cannot support a truthful `terminated`: the window
// covers the timeout path, cancellation, leader exit and child creation. And on
// an RD Session Host the enclosing session job forbids joining a second job, so
// AssignProcessToJobObject is denied outright
// (sessionbroker/spawner_windows.go). Following that precedent we still run the
// script — refusing would break RDS entirely — but leave contained=false so a
// later cancel can never claim the tree is gone.
//
// A Resume failure IS fatal: the process would sit suspended forever.
func launchContained(p windowsJobPrimitives, spec launchSpec, running *runningExecution) error {
	if p == nil {
		return errors.New("no Windows job primitives available")
	}

	process, err := p.CreateProcessSuspended(spec)
	if err != nil {
		return err
	}

	contained := false
	job, err := p.CreateJob()
	if err != nil {
		log.Warn("could not create job object for script containment; children may survive a cancel", "error", err.Error())
	} else if limitErr := p.SetJobLimits(job, jobObjectLimitKillOnJobClose); limitErr != nil {
		log.Warn("could not set job object limits for script containment", "error", limitErr.Error())
	} else if assignErr := p.AssignProcess(job, process); assignErr != nil {
		// Expected on RDS. Degrade, do not fail.
		log.Warn("job object assignment denied; script runs uncontained", "error", assignErr.Error())
	} else {
		contained = true
	}

	running.attachJob(p, job, process, contained)

	if err := p.Resume(process); err != nil {
		return err
	}
	return nil
}

// releaseContainment drops the Job Object once the script has exited. It is a
// no-op on Unix, where the process group needs no teardown.
//
// KILL_ON_JOB_CLOSE is cleared FIRST, and that order is the entire point:
// closing the handle with the flag still set would kill exactly the descendants
// a normally-completed script legitimately left running (an installer, an
// updater). This fires on EVERY successful completion, not only on cancel, so
// getting the order wrong would silently kill customer processes fleet-wide on
// green runs. Same precedent and same reasoning as
// remote/tools/software_install_process_tree_windows.go's release().
//
// If the flag cannot be cleared we LEAK the handle rather than close it — one
// kernel handle on a path that should never occur, versus taking those
// descendants down.
func releaseContainment(running *runningExecution) {
	primitives, job, _ := running.containment()
	if primitives == nil || !job.valid() {
		return
	}
	if err := primitives.SetJobLimits(job, 0); err != nil {
		log.Warn("could not clear job kill-on-close; retaining the handle so any detached children survive",
			"error", err.Error())
		return
	}
	if err := primitives.CloseJob(job); err != nil {
		log.Warn("could not release script job object", "error", err.Error())
	}
}

// jobLeftovers lists the processes still in a job as "name (pid)". A seam:
// job_windows.go reads the real job; elsewhere there is no job to read.
var jobLeftovers = listJobLeftovers

// jobDrain is how the post-exit wait of a hang-watched script ended.
type jobDrain int

const (
	// jobDrainNone: no wait. Not hang-watched, or the run was already stopped
	// (timeout, cancel, hang) before the script exited.
	jobDrainNone jobDrain = iota
	// jobDrainEmptied: everything the script started finished on its own.
	jobDrainEmptied
	// jobDrainStopped: the run's context ended during the wait: the hang
	// watch saw a leftover waiting on a hidden window, a cancel, or the
	// script timeout. What is left is terminated.
	jobDrainStopped
	// jobDrainExpired: the grace ran out with programs still running and no
	// sign that they wait for input. They are released, not killed.
	jobDrainExpired
)

// jobDrainGrace and jobDrainPoll are seams so tests can shrink them. The grace
// outlasts hangwatch.DefaultLimits.IdleAfter plus a few samples, so a leftover
// that sits on a hidden dialog is caught by the still-running hang watch
// before the grace ends.
var (
	jobDrainGrace = 2 * time.Minute
	jobDrainPoll  = time.Second
)

// awaitJobDrain runs after a hang-watched script exited on its own, while the
// hang watch keeps watching the job. An update can legitimately outlive its
// script: an NSIS uninstaller relaunched from %TEMP% by winget's
// uninstallPrevious, or a bootstrapper whose real setup is still running.
// Killing those the moment PowerShell exits would leave software half-removed
// or half-installed (the same rule waitForRegistryUninstall follows). But the
// same mechanism let NSIS's Un.exe sit forever on a hidden "linphone.exe is
// running" dialog after winget had reported success, proven on a real device.
// So wait for the job to empty, and let the hang watch decide whether what is
// left is stuck. The run's context still carries the script timeout, which
// caps the wait.
func awaitJobDrain(ctx context.Context, script ScriptExecution, running *runningExecution) jobDrain {
	primitives, job, _ := running.containment()
	if primitives == nil || !scriptHangWatchWanted(script, running.isContained(), job.valid()) {
		return jobDrainNone
	}
	grace := time.NewTimer(jobDrainGrace)
	defer grace.Stop()
	poll := time.NewTicker(jobDrainPoll)
	defer poll.Stop()
	for {
		// A job that cannot be read lists nothing and counts as empty, so the
		// job is released: the pre-hang-watch behaviour.
		if len(jobLeftovers(job)) == 0 {
			return jobDrainEmptied
		}
		select {
		case <-ctx.Done():
			return jobDrainStopped
		case <-grace.C:
			return jobDrainExpired
		case <-poll.C:
		}
	}
}

// finishContainment ends containment once cmd.Wait (and, for a hang-watched
// script, awaitJobDrain) has returned. It must run after the hang watch is
// joined: the watcher reads the job handle this closes.
//
// Ordinary scripts, and a hang-watched job that emptied or outlived the grace,
// keep releaseContainment so whatever is still running survives. A
// hang-watched job is terminated only when its run was stopped: before the
// script exited (cmd.Cancel already terminated it; this is a second kill) or
// during the drain. Services are started by the SCM, not by the script, so
// they are not in the job and are never touched.
//
// It returns the programs worth naming in the result: those stopped during
// the drain, or those left running when the grace expired. A run stopped
// before the script exited reports none; its own error already says why, and
// TerminateJobObject does not wait, so the list would name processes that
// are already dying.
func finishContainment(script ScriptExecution, running *runningExecution, drain jobDrain) []string {
	primitives, job, _ := running.containment()
	if primitives == nil || !scriptHangWatchWanted(script, running.isContained(), job.valid()) {
		releaseContainment(running)
		return nil
	}
	switch drain {
	case jobDrainEmptied:
		releaseContainment(running)
		return nil
	case jobDrainExpired:
		left := jobLeftovers(job)
		releaseContainment(running)
		return left
	}
	var left []string
	if drain == jobDrainStopped {
		left = jobLeftovers(job)
	}
	if err := primitives.TerminateJob(job); err != nil {
		log.Warn("could not stop what the update left running; closing the job with kill-on-close set",
			"error", err.Error())
	}
	// KILL_ON_JOB_CLOSE is still set, so closing the handle is a second kill.
	if err := primitives.CloseJob(job); err != nil {
		log.Warn("could not close the update's job object", "error", err.Error())
	}
	return left
}

// leftoversNotice is the stderr line for the programs finishContainment
// returned.
func leftoversNotice(drain jobDrain, left []string) string {
	if drain == jobDrainExpired {
		return fmt.Sprintf("[breeze: %d program(s) the update started were still running when it finished and were left running: %s]",
			len(left), strings.Join(left, ", "))
	}
	return fmt.Sprintf("[breeze: stopped %d program(s) the update left running: %s]",
		len(left), strings.Join(left, ", "))
}

// abortContainment is releaseContainment's counterpart for a start that FAILED
// after the process already existed.
//
// The Windows case it exists for: CreateProcessSuspended, CreateJob,
// SetJobLimits and AssignProcess all succeed and then ResumeThread fails. The
// process is created, contained and suspended — it has not run an instruction
// and never will. releaseContainment would clear KILL_ON_JOB_CLOSE and drop the
// only handle that could ever kill it, stranding a suspended process that no
// later Cancel can find (Execute's release() has already forgotten the id).
// Terminate, then close with the flag intact.
func abortContainment(running *runningExecution) {
	primitives, job, cmd := running.containment()
	if primitives != nil && job.valid() {
		if err := primitives.TerminateJob(job); err != nil {
			log.Error("could not terminate the job object of a process that never started",
				"error", err.Error())
		}
		if err := primitives.CloseJob(job); err != nil {
			log.Warn("could not close the job object of a process that never started",
				"error", err.Error())
		}
		return
	}
	// Uncontained, or Unix (where a failed cmd.Start leaves no process at all).
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

// terminateProcessTreeWindows is the hard kill for a contained script.
//
// There is no graceful phase on Windows: GenerateConsoleCtrlEvent needs a
// shared console and our children are launched CREATE_NO_WINDOW, so
// graceSeconds is deliberately ignored rather than silently waited out.
func terminateProcessTreeWindows(running *runningExecution, _ int) error {
	primitives, job, cmd := running.containment()
	if primitives != nil && job.valid() {
		return primitives.TerminateJob(job)
	}
	// Uncontained (assignment denied, or job creation failed): the best we can
	// do is kill the leader. contained is already false, so the caller will
	// report kill_failed rather than terminated.
	if cmd != nil && cmd.Process != nil {
		return cmd.Process.Kill()
	}
	return nil
}
