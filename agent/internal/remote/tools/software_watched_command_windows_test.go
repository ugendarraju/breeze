//go:build windows

package tools

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/hangwatch"
)

const (
	watchedHelperEnv  = "BREEZE_WATCHED_HELPER"
	watchedPIDFileEnv = "BREEZE_WATCHED_PIDFILE"
)

// runWatchedCommandHelperIfRequested turns the test binary into the process
// tree the tests watch: a parent that starts a grandchild (which shows a
// MessageBox or just sleeps) and waits for it, like winget waiting on an
// installer.
func runWatchedCommandHelperIfRequested() {
	switch mode := os.Getenv(watchedHelperEnv); mode {
	case "":
		return
	case "echo":
		fmt.Println("hello from the watched command")
	case "msgbox":
		text, _ := windows.UTF16PtrFromString("Are you sure?")
		caption, _ := windows.UTF16PtrFromString("BreezeHangTest")
		_, _, _ = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0,
			uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(caption)), 4 /* MB_YESNO */)
	case "sleep":
		time.Sleep(10 * time.Minute)
	case "parent-msgbox", "parent-sleep":
		child := exec.Command(os.Args[0], "-test.run=^$")
		child.Env = append(os.Environ(), watchedHelperEnv+"="+strings.TrimPrefix(mode, "parent-"))
		child.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
		if err := child.Start(); err != nil {
			os.Exit(3)
		}
		_ = os.WriteFile(os.Getenv(watchedPIDFileEnv), []byte(strconv.Itoa(child.Process.Pid)), 0o600)
		_ = child.Wait()
	}
	os.Exit(0)
}

func watchedHelperCommand(ctx context.Context, t *testing.T, mode string) (*exec.Cmd, string) {
	t.Helper()
	pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
	cmd := attemptCommand(ctx, uninstallAttempt{
		command: os.Args[0],
		args:    []string{"-test.run=^$"},
		env:     []string{watchedHelperEnv + "=" + mode, watchedPIDFileEnv + "=" + pidFile},
	})
	return cmd, pidFile
}

func readGrandchildPID(t *testing.T, pidFile string) uint32 {
	t.Helper()
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("grandchild pid: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	return uint32(pid)
}

// requireGone fails unless pid has exited (or no longer exists) within 5s.
func requireGone(t *testing.T, what string, pid uint32) {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return // gone
	}
	defer windows.CloseHandle(h)
	if ev, _ := windows.WaitForSingleObject(h, 5000); ev != windows.WAIT_OBJECT_0 {
		_ = windows.TerminateProcess(h, 1)
		t.Fatalf("%s (pid %d) is still running", what, pid)
	}
}

func useFastWatchLimits(t *testing.T) {
	t.Helper()
	orig := watchedCommandLimits
	t.Cleanup(func() { watchedCommandLimits = orig })
	watchedCommandLimits = hangwatch.Limits{Sample: 200 * time.Millisecond, MinRun: 0, IdleAfter: 1500 * time.Millisecond, CPUNoise: 150 * time.Millisecond, IONoise: 1 << 20}
}

// A grandchild waiting on a MessageBox: runWatchedCommand returns the hang with
// the dialog's text and leaves neither process behind.
func TestRunWatchedCommandStopsTreeWaitingOnHiddenDialog(t *testing.T) {
	useFastWatchLimits(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd, pidFile := watchedHelperCommand(ctx, t, "parent-msgbox")

	start := time.Now()
	_, err := runWatchedCommand(ctx, cmd)
	var hang *hangwatch.HangError
	if !errors.As(err, &hang) {
		t.Fatalf("expected a HangError, got %T %v", err, err)
	}
	if !strings.Contains(err.Error(), "is waiting for input on a hidden window: 'BreezeHangTest: Are you sure?' [buttons: Yes, No]") {
		t.Fatalf("unexpected hang text %q", err.Error())
	}
	if time.Since(start) > 60*time.Second {
		t.Fatalf("took %s", time.Since(start))
	}
	requireGone(t, "child", uint32(cmd.Process.Pid))
	requireGone(t, "grandchild", readGrandchildPID(t, pidFile))
}

// At the deadline the whole tree is stopped, not just the direct child.
func TestRunWatchedCommandTimeoutStopsGrandchild(t *testing.T) {
	useFastWatchLimits(t)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	cmd, pidFile := watchedHelperCommand(ctx, t, "parent-sleep")

	_, err := runWatchedCommand(ctx, cmd)
	var timeout *watchedTimeoutError
	if !errors.As(err, &timeout) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected a watched timeout, got %T %v", err, err)
	}
	if !strings.HasSuffix(err.Error(), "; process tree stopped") || !strings.HasPrefix(err.Error(), "timed out after ") {
		t.Fatalf("unexpected timeout text %q", err.Error())
	}
	requireGone(t, "child", uint32(cmd.Process.Pid))
	requireGone(t, "grandchild", readGrandchildPID(t, pidFile))
}

func TestRunWatchedCommandCapturesOutputOnSuccess(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd, _ := watchedHelperCommand(ctx, t, "echo")
	out, err := runWatchedCommand(ctx, cmd)
	if err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if !strings.Contains(string(out), "hello from the watched command") {
		t.Fatalf("output not captured: %q", out)
	}
}
