//go:build windows

package executor

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// startScriptHangWatch watches the script's job when scriptHangWatchWanted
// allows it. On a verdict it cancels the run's context, so the existing
// cmd.Cancel path stops the whole job; after the script has exited (during
// awaitJobDrain) cmd.Cancel no longer runs and finishContainment terminates the
// job instead. The returned stop joins the watcher and
// reports its verdict; it must run before finishContainment closes the job.
func startScriptHangWatch(script ScriptExecution, running *runningExecution, cancel context.CancelFunc) func() *hangwatch.HangError {
	_, job, _ := running.containment()
	if !scriptHangWatchWanted(script, running.isContained(), job.valid()) {
		return noScriptHang
	}
	handle, err := nativeJobHandle(job)
	if err != nil {
		return noScriptHang
	}
	ctx, stop := context.WithCancel(context.Background())
	verdict := make(chan *hangwatch.HangError, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if h := hangwatch.Watch(ctx, scriptJobProbe{job: handle, cancel: cancel}, scriptHangLimits); h != nil {
			verdict <- h
		}
	}()
	return func() *hangwatch.HangError {
		stop()
		wg.Wait()
		select {
		case h := <-verdict:
			return h
		default:
			return nil
		}
	}
}

type scriptJobProbe struct {
	job    windows.Handle
	cancel context.CancelFunc
}

func (p scriptJobProbe) Sample() hangwatch.Sample { return hangwatch.SampleJob(p.job) }

func (p scriptJobProbe) Kill() error {
	p.cancel()
	return nil
}

// listJobLeftovers names the processes still in the job, read just before
// finishContainment terminates it. Best effort: a process that exits between
// listing and lookup is reported by pid alone.
func listJobLeftovers(job jobHandle) []string {
	handle, err := nativeJobHandle(job)
	if err != nil {
		return nil
	}
	pids, err := hangwatch.JobPIDs(handle)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(pids))
	for _, pid := range pids {
		name := processImageBaseName(pid)
		if name == "" {
			name = "pid"
		}
		out = append(out, fmt.Sprintf("%s (%d)", name, pid))
	}
	return out
}

// processImageBaseName mirrors hangwatch's unexported processBaseName.
func processImageBaseName(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer func() { _ = windows.CloseHandle(h) }()
	buf := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return ""
	}
	return filepath.Base(windows.UTF16ToString(buf[:size]))
}
