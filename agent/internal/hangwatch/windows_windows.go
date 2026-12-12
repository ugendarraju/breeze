//go:build windows

package hangwatch

import (
	"log/slog"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Window enumeration for the probe.
//
// Children the agent starts are created with a NULL lpDesktop, so they inherit
// the agent's window station and desktop: for the service that is the
// non-interactive Service-0x0-3e7$\Default, for a console run WinSta0\Default.
// The desktop named "Default" on the process's own window station is therefore
// where an installer's dialog lands, and it is enumerated explicitly with
// EnumDesktopWindows so the answer never depends on which desktop the OS thread
// happens to be attached to.
//
// Enumeration runs on a fresh goroutine pinned with runtime.LockOSThread and
// never unlocked, so the thread exits with the goroutine and no USER32 thread
// state leaks into the Go scheduler's pool (pamactuator moves its own threads to
// other desktops; this code never shares a thread with it).

var (
	user32                      = windows.NewLazySystemDLL("user32.dll")
	procEnumDesktopWindows      = user32.NewProc("EnumDesktopWindows")
	procEnumChildWindows        = user32.NewProc("EnumChildWindows")
	procOpenDesktopW            = user32.NewProc("OpenDesktopW")
	procCloseDesktop            = user32.NewProc("CloseDesktop")
	procGetProcessWindowStation = user32.NewProc("GetProcessWindowStation")
	procGetUserObjectInfoW      = user32.NewProc("GetUserObjectInformationW")
	procSendMessageTimeoutW     = user32.NewProc("SendMessageTimeoutW")
	procGetWindowRect           = user32.NewProc("GetWindowRect")
	procGetWindowLongPtrW       = user32.NewProc("GetWindowLongPtrW")
	procGetParent               = user32.NewProc("GetParent")
)

const (
	desktopReadObjects = 0x0001
	desktopEnumerate   = 0x0040
	uoiName            = 2
	gwlStyle           = ^uintptr(15) // GWL_STYLE (-16)

	wmGetText        = 0x000D
	smtoBlock        = 0x0001
	smtoAbortIfHung  = 0x0002
	textTimeoutMilli = 500

	enumTimeout = 30 * time.Second
)

// Windows owned by console hosts are not installer UI: a console program the
// agent starts without CREATE_NO_WINDOW gets one on the service desktop too.
var ignoredWindowClasses = map[string]bool{
	"ConsoleWindowClass":  true,
	"PseudoConsoleWindow": true,
}

// Callbacks are created once: windows.NewCallback slots are limited and never
// freed. Per-call state is looked up by the integer passed as lParam.
var (
	enumMu     sync.Mutex
	enumNext   uintptr
	enumStates = map[uintptr]*[]windows.HWND{}

	enumCallback = windows.NewCallback(func(hwnd windows.HWND, key uintptr) uintptr {
		enumMu.Lock()
		if list, ok := enumStates[key]; ok {
			*list = append(*list, hwnd)
		}
		enumMu.Unlock()
		return 1 // continue
	})

	logDesktopOnce sync.Once
)

// collect runs fn(callback, key) and returns every window handle the callback
// was given.
func collect(fn func(cb, key uintptr)) []windows.HWND {
	var list []windows.HWND
	enumMu.Lock()
	enumNext++
	key := enumNext
	enumStates[key] = &list
	enumMu.Unlock()
	fn(enumCallback, key)
	enumMu.Lock()
	delete(enumStates, key)
	enumMu.Unlock()
	return list
}

// ListWindows returns the visible top-level windows owned by any of pids, with
// their caption and up to MaxTexts control texts.
func ListWindows(pids []uint32) []Window {
	if len(pids) == 0 {
		return nil
	}
	set := make(map[uint32]bool, len(pids))
	for _, p := range pids {
		set[p] = true
	}
	ch := make(chan []Window, 1)
	go func() {
		runtime.LockOSThread() // never unlocked: see the file comment
		ch <- enumTreeWindows(set)
	}()
	select {
	case ws := <-ch:
		return ws
	case <-time.After(enumTimeout):
		return nil
	}
}

func enumTreeWindows(pids map[uint32]bool) []Window {
	logDesktopOnce.Do(logDesktop)

	name, _ := windows.UTF16PtrFromString("Default")
	desk, _, _ := procOpenDesktopW.Call(uintptr(unsafe.Pointer(name)), 0, 0, desktopReadObjects|desktopEnumerate)
	var handles []windows.HWND
	if desk != 0 {
		handles = collect(func(cb, key uintptr) { _, _, _ = procEnumDesktopWindows.Call(desk, cb, key) })
		_, _, _ = procCloseDesktop.Call(desk)
	} else {
		// Thread desktop: the process's own on a fresh thread.
		handles = collect(func(cb, key uintptr) { _, _, _ = procEnumDesktopWindows.Call(0, cb, key) })
	}

	exes := map[uint32]string{}
	var out []Window
	for _, h := range handles {
		var pid uint32
		if _, err := windows.GetWindowThreadProcessId(h, &pid); err != nil || !pids[pid] {
			continue
		}
		// Not IsWindowVisible: it is false for every window on the service
		// window station (see styleVisible).
		if !shown(h) || !hasArea(h) {
			continue
		}
		class := className(h)
		if ignoredWindowClasses[class] {
			continue
		}
		exe, ok := exes[pid]
		if !ok {
			exe = processBaseName(pid)
			exes[pid] = exe
		}
		w := Window{PID: pid, Exe: exe, Class: class, Title: SanitizeText(windowText(h), MaxTextRunes)}
		w.Texts, w.Buttons = controlTexts(h)
		out = append(out, w)
	}
	return out
}

func logDesktop() {
	station, _, _ := procGetProcessWindowStation.Call()
	slog.Info("hangwatch: enumerating installer windows", "windowStation", userObjectName(station), "desktop", "Default")
}

func userObjectName(h uintptr) string {
	if h == 0 {
		return ""
	}
	buf := make([]uint16, 256)
	var needed uint32
	r, _, _ := procGetUserObjectInfoW.Call(h, uoiName, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*2), uintptr(unsafe.Pointer(&needed)))
	if r == 0 {
		return ""
	}
	return windows.UTF16ToString(buf)
}

func hasArea(h windows.HWND) bool {
	var r windows.Rect
	ok, _, _ := procGetWindowRect.Call(uintptr(h), uintptr(unsafe.Pointer(&r)))
	return ok != 0 && r.Right > r.Left && r.Bottom > r.Top
}

// shown reports whether the window's own WS_VISIBLE style bit is set.
func shown(h windows.HWND) bool {
	return styleVisible(windowStyle(uintptr(h)))
}

func windowStyle(h uintptr) uintptr {
	style, _, _ := procGetWindowLongPtrW.Call(h, gwlStyle)
	return style
}

// parentWindow is GetParent; 0 when h has none (or no longer exists).
func parentWindow(h uintptr) uintptr {
	p, _, _ := procGetParent.Call(h)
	return p
}

func className(h windows.HWND) string {
	buf := make([]uint16, 256)
	n, err := windows.GetClassName(h, &buf[0], int32(len(buf)))
	if err != nil || n <= 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:n])
}

// windowText reads a window's text with WM_GETTEXT bounded by a timeout, so a
// hung UI thread cannot block the watcher. GetWindowText would only return the
// caption of another process's controls.
func windowText(h windows.HWND) string {
	buf := make([]uint16, 512)
	var result uintptr
	r, _, _ := procSendMessageTimeoutW.Call(uintptr(h), wmGetText, uintptr(len(buf)), uintptr(unsafe.Pointer(&buf[0])),
		smtoAbortIfHung|smtoBlock, textTimeoutMilli, uintptr(unsafe.Pointer(&result)))
	if r == 0 {
		return ""
	}
	return windows.UTF16ToString(buf)
}

// controlTexts returns the text of the window's Static controls and the labels
// of its Buttons, MaxTexts in total. Edit controls (which is where a password
// field lives) and every other class are never read.
func controlTexts(h windows.HWND) (texts, buttons []string) {
	children := collect(func(cb, key uintptr) { _, _, _ = procEnumChildWindows.Call(uintptr(h), cb, key) })
	for _, c := range children {
		if len(texts)+len(buttons) >= MaxTexts {
			break
		}
		// WS_VISIBLE on the child and every window up to h, not
		// IsWindowVisible (see styleVisible and shownUpTo).
		if !shownUpTo(uintptr(c), uintptr(h), parentWindow, windowStyle) {
			continue
		}
		class := className(c)
		lower := strings.ToLower(class)
		if strings.Contains(lower, "edit") {
			continue
		}
		isButton := lower == "button"
		if !isButton && lower != "static" {
			continue
		}
		text := windowText(c)
		if isButton {
			text = stripAccelerator(text)
		}
		text = SanitizeText(text, MaxTextRunes)
		if text == "" {
			continue
		}
		if isButton {
			buttons = append(buttons, text)
		} else {
			texts = append(texts, text)
		}
	}
	return texts, buttons
}

// stripAccelerator turns "&Uninstall" into "Uninstall" and "&&" into "&".
func stripAccelerator(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '&' {
			if i+1 < len(s) && s[i+1] == '&' {
				b.WriteByte('&')
				i++
			}
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func processBaseName(pid uint32) string {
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
