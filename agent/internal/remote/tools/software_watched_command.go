package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// runWatchedCommand runs one package-manager or uninstaller command the way
// uninstall and update attempts need it on a service with no visible desktop:
//
//   - the command and everything it starts run in one installerProcessTree
//     (a Job Object on Windows, created suspended so nothing escapes it);
//   - a hangwatch watcher stops the whole tree as soon as it is waiting for
//     input on a window nobody can see, and the result is a *hangwatch.HangError
//     naming that window;
//   - at the context deadline the whole tree is stopped, not just the direct
//     child, and the result is a *watchedTimeoutError;
//   - a command that exits on its own releases the tree without signalling
//     anything, so a detached child it legitimately left running survives.
//
// cmd must come from procspawn (attemptCommand) so the spawn contract holds.
// stdout and stderr are merged into one capped buffer, like CombinedOutput.
func runWatchedCommand(ctx context.Context, cmd *exec.Cmd) ([]byte, error) {
	started := time.Now()
	tree := newInstallerProcessTree()
	tree.prepare(cmd)
	prepareWatchedCommand(cmd)
	cmd.WaitDelay = installerWaitDelay

	buf := &cappedBuffer{limit: maxWatchedOutputBytes}
	cmd.Stdout = buf
	cmd.Stderr = buf
	// The default Cancel kills the direct child only.
	// When the tree could not be contained (no job, RDS) tree.kill does
	// nothing, so the leader is killed too.
	cmd.Cancel = func() error {
		tree.kill(cmd)
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		return nil
	}

	if err := cmd.Start(); err != nil {
		tree.release()
		return nil, err
	}
	if err := tree.adopt(cmd); err != nil {
		_ = cmd.Wait()
		tree.release()
		return buf.Bytes(), err
	}

	watchCtx, stopWatch := context.WithCancel(ctx)
	hangCh := make(chan *hangwatch.HangError, 1)
	var watching sync.WaitGroup
	if probe := tree.probe(); probe != nil {
		watching.Add(1)
		go func() {
			defer watching.Done()
			if h := hangwatch.Watch(watchCtx, probe, watchedCommandLimits); h != nil {
				hangCh <- h
			}
		}()
	}

	waitErr := cmd.Wait()
	// Join the watcher before touching the tree again: a late kill must not
	// race release.
	stopWatch()
	watching.Wait()
	output := buf.Bytes()

	select {
	case h := <-hangCh:
		tree.kill(cmd)
		tree.release()
		return output, h
	default:
	}

	exitedOK := cmd.ProcessState != nil && cmd.ProcessState.Exited() && cmd.ProcessState.ExitCode() == 0
	if ctx.Err() == context.DeadlineExceeded && !exitedOK {
		tree.kill(cmd)
		_ = cmd.Process.Kill()
		tree.release()
		d := time.Since(started)
		if deadline, ok := ctx.Deadline(); ok {
			d = deadline.Sub(started)
		}
		return output, &watchedTimeoutError{after: d.Round(time.Second)}
	}

	tree.release()
	if waitErr != nil && errors.Is(waitErr, exec.ErrWaitDelay) && exitedOK {
		// The command finished; only a detached descendant kept the pipes open.
		waitErr = nil
	}
	return output, waitErr
}

// watchedCommandLimits is a seam so tests can shrink the hang thresholds.
var watchedCommandLimits = hangwatch.DefaultLimits

const maxWatchedOutputBytes = 1 << 20

// watchedTimeoutError is the deadline result of runWatchedCommand.
type watchedTimeoutError struct{ after time.Duration }

func (e *watchedTimeoutError) Error() string {
	return fmt.Sprintf("timed out after %s; process tree stopped", e.after)
}

func (e *watchedTimeoutError) Unwrap() error { return context.DeadlineExceeded }

// stopsAttempts reports whether an attempt's error means the remaining attempts
// must not run: they would relaunch the same stuck installer while nobody can
// answer it.
func stopsAttempts(err error) bool {
	var hang *hangwatch.HangError
	return errors.As(err, &hang) || errors.Is(err, context.DeadlineExceeded)
}

// cappedBuffer is lockedBuffer with a size cap: with WaitDelay, Wait can return
// while an abandoned descendant's copy goroutine is still writing.
type cappedBuffer struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if room := b.limit - b.buf.Len(); room < len(p) {
		if room > 0 {
			b.buf.Write(p[:room])
		}
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *cappedBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.buf.Bytes()...)
}
