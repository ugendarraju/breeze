//go:build windows

// Package winproc holds small Win32 process helpers shared by the packages that
// launch children suspended so a Job Object can be assigned before the child
// runs a single instruction (executor's script containment and the tools
// installer/uninstaller process tree).
package winproc

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ResumeProcessThreads resumes the threads of a process created with
// CREATE_SUSPENDED. os/exec closes the primary thread handle it got from
// CreateProcess, so the thread is re-opened by enumerating the process's
// threads — a CREATE_SUSPENDED process has exactly one.
func ResumeProcessThreads(pid uint32) error {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return fmt.Errorf("CreateToolhelp32Snapshot: %w", err)
	}
	defer func() { _ = windows.CloseHandle(snapshot) }()

	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Thread32First(snapshot, &entry); err != nil {
		return fmt.Errorf("Thread32First: %w", err)
	}
	resumed := 0
	for {
		if entry.OwnerProcessID == pid {
			thread, openErr := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
			if openErr == nil {
				count, resumeErr := windows.ResumeThread(thread)
				_ = windows.CloseHandle(thread)
				if resumeErr == nil && count != 0xffffffff {
					resumed++
				}
			}
		}
		if err := windows.Thread32Next(snapshot, &entry); err != nil {
			break
		}
	}
	if resumed == 0 {
		return errors.New("ResumeThread: no thread of the suspended process could be resumed")
	}
	return nil
}
