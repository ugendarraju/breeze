package tools

import (
	"context"
	"os/exec"
	"sync"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

// cmdProcess is a started registry uninstaller inside its process tree, with a
// hang watcher over the tree when the platform provides one.
type cmdProcess struct {
	cmd       *exec.Cmd
	tree      installerProcessTree
	hang      chan error
	stopWatch context.CancelFunc
	watching  sync.WaitGroup
	once      sync.Once
}

// startWatchedProcess wraps a started, adopted command and starts watching it.
func startWatchedProcess(cmd *exec.Cmd, tree installerProcessTree) *cmdProcess {
	ctx, cancel := context.WithCancel(context.Background())
	p := &cmdProcess{cmd: cmd, tree: tree, hang: make(chan error, 1), stopWatch: cancel}
	if probe := tree.probe(); probe != nil {
		p.watching.Add(1)
		go func() {
			defer p.watching.Done()
			if h := hangwatch.Watch(ctx, probe, watchedCommandLimits); h != nil {
				p.hang <- h
			}
		}()
	}
	return p
}

func (p *cmdProcess) Wait() error        { return p.cmd.Wait() }
func (p *cmdProcess) Hang() <-chan error { return p.hang }

// Kill stops the whole tree (the direct child too, when it was never
// contained) and the watcher.
func (p *cmdProcess) Kill() error {
	p.tree.kill(p.cmd)
	var err error
	if p.cmd.Process != nil {
		err = p.cmd.Process.Kill()
	}
	p.finish(false)
	return err
}

// Release stops watching and lets go of the tree without stopping anything.
func (p *cmdProcess) Release() { p.finish(true) }

func (p *cmdProcess) finish(release bool) {
	p.once.Do(func() {
		p.stopWatch()
		p.watching.Wait()
		if release {
			p.tree.release()
		} else {
			p.tree.kill(p.cmd)
			p.tree.release()
		}
	})
}
