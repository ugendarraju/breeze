//go:build windows

package hangwatch

import (
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const helperEnv = "BREEZE_HANGWATCH_HELPER"

// TestMain doubles as the helper child: with helperEnv=msgbox the test binary
// shows a MessageBox and blocks on it, like an installer asking "Are you sure?"
// on a desktop nobody watches.
func TestMain(m *testing.M) {
	if os.Getenv(helperEnv) == "msgbox" {
		showTestMessageBox()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func showTestMessageBox() {
	text, _ := windows.UTF16PtrFromString("Are you sure?")
	caption, _ := windows.UTF16PtrFromString("BreezeHangTest")
	const mbYesNo = 0x00000004
	_, _, _ = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0,
		uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(caption)), mbYesNo)
}

// startHelperInJob starts the message-box helper in a fresh job object.
func startHelperInJob(t *testing.T, attr *syscall.SysProcAttr) windows.Handle {
	t.Helper()
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), helperEnv+"=msgbox")
	cmd.SysProcAttr = attr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	proc, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(proc)
	if err := windows.AssignProcessToJobObject(job, proc); err != nil {
		_ = cmd.Process.Kill()
		t.Fatalf("assign: %v", err)
	}
	t.Cleanup(func() {
		_ = windows.TerminateJobObject(job, 1)
		_ = windows.CloseHandle(job)
		_ = cmd.Wait()
	})
	return job
}

func waitForWindow(job windows.Handle, within time.Duration) (Sample, bool) {
	deadline := time.Now().Add(within)
	var s Sample
	for time.Now().Before(deadline) {
		s = SampleJob(job)
		if s.OK && len(s.Windows) > 0 {
			return s, true
		}
		time.Sleep(200 * time.Millisecond)
	}
	return s, false
}

// The real probe finds the MessageBox the child owns, with its caption, text
// and buttons.
func TestSampleJobFindsMessageBox(t *testing.T) {
	job := startHelperInJob(t, nil)
	s, ok := waitForWindow(job, 20*time.Second)
	if !ok {
		t.Fatalf("no window found in the job (sample %+v)", s)
	}
	w := pickWindow(s.Windows)
	if w.Class != "#32770" || w.Title != "BreezeHangTest" {
		t.Fatalf("unexpected window %+v", w)
	}
	if !strings.Contains(strings.Join(w.Texts, "|"), "Are you sure?") {
		t.Fatalf("message text not captured: %+v", w)
	}
	if strings.Join(w.Buttons, ",") != "Yes,No" {
		t.Fatalf("buttons not captured: %+v", w)
	}
	if !strings.EqualFold(w.Exe, "hangwatch.test.exe") {
		t.Fatalf("exe = %q", w.Exe)
	}
	if !s.IOKnown {
		t.Fatal("job I/O accounting should be known")
	}
	got := (&HangError{Window: w}).Error()
	want := "hangwatch.test.exe is waiting for input on a hidden window: 'BreezeHangTest: Are you sure?' [buttons: Yes, No]"
	if !strings.EqualFold(got, want) {
		t.Fatalf("Error() = %q", got)
	}
}
