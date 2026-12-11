//go:build windows

package executor

import (
	"context"
	"sync"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// startScriptHangWatch watches the script's job when scriptHangWatchWanted
// allows it. On a verdict it cancels the run's context, so the existing
// cmd.Cancel path stops the whole job. The returned stop joins the watcher and
// reports its verdict; it must run before releaseContainment closes the job.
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
