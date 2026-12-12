// Package hangwatch notices a process tree that is stuck waiting for input on a
// window nobody can see.
//
// The agent runs as a Windows service. Every process it starts inherits the
// service's non-interactive desktop, so an installer or uninstaller that shows a
// dialog despite its silent switches ("Are you sure?", a wizard, an error box)
// waits there forever: nobody can click it. Before this package the only way out
// was the 10–30 minute command timeout, after which only the direct child was
// killed.
//
// A tree is declared hung only when ALL of these hold:
//
//   - it has run for at least Limits.MinRun;
//   - its CPU time (and I/O, where the platform counts it) has not grown by more
//     than the noise floor for at least Limits.IdleAfter;
//   - a process in the tree has owned a visible top-level window that waits for
//     input (a dialog, or a window with a button; see waitsForInput) for that
//     whole idle span, i.e. at its start and now.
//
// No window means no verdict, ever: a silent MSI waiting on the Windows
// Installer service or a slow download looks idle too, and those must run to
// their normal timeout.
//
// The decision (Detector) and the loop (Watch) are pure Go so they are tested on
// every OS. The Windows probe (job accounting, the job's process list, window
// enumeration) lives in the _windows.go files; there is no probe elsewhere, so
// callers on other platforms simply do not watch.
package hangwatch

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Limits configures the detector. The zero value disables watching.
type Limits struct {
	// Sample is how often the tree is sampled.
	Sample time.Duration
	// MinRun is the grace period before a hang may be declared at all.
	MinRun time.Duration
	// IdleAfter is how long the tree must be flat, with a window up, before it
	// is declared hung.
	IdleAfter time.Duration
	// CPUNoise is CPU growth that still counts as flat (sampling jitter, a
	// caret blinking).
	CPUNoise time.Duration
	// IONoise is I/O byte growth that still counts as flat.
	IONoise uint64
}

// DefaultLimits is what the agent uses for installers, uninstallers and the
// guarded update script.
var DefaultLimits = Limits{
	Sample:    5 * time.Second,
	MinRun:    45 * time.Second,
	IdleAfter: 90 * time.Second,
	CPUNoise:  150 * time.Millisecond,
	IONoise:   1 << 20,
}

// Enabled reports whether l can ever fire.
func (l Limits) Enabled() bool { return l.Sample > 0 && l.IdleAfter > 0 }

// Window is a visible top-level window owned by a process in the tree.
type Window struct {
	PID     uint32
	Exe     string // base name of the owning process image
	Class   string
	Title   string
	Texts   []string // static/label text of the window's controls
	Buttons []string // button labels, accelerators removed
}

// dialogClass is the window class of MessageBox and of most installer dialogs.
const dialogClass = "#32770"

// Sample is one reading of the tree.
type Sample struct {
	// OK is false when the tree could not be read; such a sample changes
	// nothing.
	OK  bool
	CPU time.Duration
	// IO is the tree's total transferred bytes; meaningful only when IOKnown.
	IO      uint64
	IOKnown bool
	Windows []Window
}

// Probe reads and stops one process tree. Implementations must be safe to call
// from the Watch goroutine while the owner waits on the process.
type Probe interface {
	Sample() Sample
	Kill() error
}

// MaxTexts and MaxTextRunes cap what a probe captures from one window.
const (
	MaxTexts     = 8
	MaxTextRunes = 200
	maxTitle     = 120
	maxSummary   = 300
)

// HangError reports a tree that was stopped because it was waiting for input on
// a hidden window.
type HangError struct {
	Window Window
	Idle   time.Duration
}

func (e *HangError) Error() string {
	exe := e.Window.Exe
	if exe == "" {
		exe = fmt.Sprintf("process %d", e.Window.PID)
	}
	title := SanitizeText(e.Window.Title, maxTitle)
	text := SanitizeText(strings.Join(e.Window.Texts, " / "), maxSummary)
	summary := title
	switch {
	case title != "" && text != "":
		summary = title + ": " + text
	case title == "":
		summary = text
	}
	msg := fmt.Sprintf("%s is waiting for input on a hidden window: '%s'", exe, summary)
	if len(e.Window.Buttons) > 0 {
		msg += " [buttons: " + SanitizeText(strings.Join(e.Window.Buttons, ", "), maxTitle) + "]"
	}
	return msg
}

// wsVisible is the WS_VISIBLE window style bit.
const wsVisible = 0x10000000

// styleVisible reports whether a window's GWL_STYLE says it was shown. The
// Windows enumeration tests this instead of IsWindowVisible: on the agent's
// non-interactive window station (Service-0x0-3e7$) IsWindowVisible is false
// for every window, a shown installer dialog included, while WS_VISIBLE still
// records whether the window was shown. A window its app keeps hidden (no
// WS_VISIBLE, such as a silent installer's never-shown main dialog) stays
// ignored.
func styleVisible(style uintptr) bool {
	return style&wsVisible != 0
}

// maxAncestorDepth bounds shownUpTo's walk, so a parent chain that never
// reaches top (a cycle, or a window destroyed mid-walk) cannot loop forever.
const maxAncestorDepth = 64

// shownUpTo reports whether child c, and every window between it and its
// top-level window top (top itself excluded), has WS_VISIBLE. IsWindowVisible
// did that walk for us but is false for everything in session 0 (see
// styleVisible). Without it, the controls of a hidden wizard or property-sheet
// page, which keep their own WS_VISIBLE while the page has none, would be read
// and could push the real prompt out of the MaxTexts captured.
func shownUpTo(c, top uintptr, parent func(uintptr) uintptr, style func(uintptr) uintptr) bool {
	for depth := 0; c != top; depth++ {
		if c == 0 || depth >= maxAncestorDepth || !styleVisible(style(c)) {
			return false
		}
		c = parent(c)
	}
	return true
}

// waitsForInput reports whether w looks like it is asking for something: a
// dialog (#32770, MessageBox and most installer prompts) or a window with a
// button. A progress-only window, such as a "silent" mode that still shows
// progress or msiexec /qb, does not; it may legitimately sit idle on a stalled
// download or the _MSIExecute mutex. Known gap: custom UIs whose buttons are
// not of class Button (VCL or Qt controls, for example) capture no buttons
// and are only seen when they are #32770 dialogs.
func waitsForInput(w Window) bool {
	return w.Class == dialogClass || len(w.Buttons) > 0
}

// inputWindows keeps the windows that waitsForInput accepts.
func inputWindows(ws []Window) []Window {
	var out []Window
	for _, w := range ws {
		if waitsForInput(w) {
			out = append(out, w)
		}
	}
	return out
}

// SanitizeText removes control and bidirectional-override characters, collapses
// whitespace and caps the result at max runes. Window text comes from another
// process and ends up in a command result shown to a technician.
func SanitizeText(s string, max int) string {
	var b strings.Builder
	space := false
	for _, r := range s {
		if r == utf8.RuneError || isBidiControl(r) {
			continue
		}
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			space = b.Len() > 0
			continue
		}
		if space {
			b.WriteByte(' ')
			space = false
		}
		b.WriteRune(r)
	}
	out := b.String()
	if max > 0 && utf8.RuneCountInString(out) > max {
		runes := []rune(out)
		out = strings.TrimSpace(string(runes[:max])) + "…"
	}
	return out
}

func isBidiControl(r rune) bool {
	switch {
	case r >= 0x202A && r <= 0x202E, r >= 0x2066 && r <= 0x2069:
		return true
	case r == 0x200E, r == 0x200F, r == 0x061C, r == 0xFEFF:
		return true
	}
	return false
}

// Detector is the pure decision half. Feed it samples in time order.
type Detector struct {
	limits Limits

	started   time.Time
	primed    bool
	lastCPU   time.Duration
	lastIO    uint64
	lastMoved time.Time
	// windowSince is when the current unbroken run of samples with a visible
	// window began; zero when the last sample had none.
	windowSince time.Time
}

// NewDetector starts a detector at start, the moment the tree was launched.
func NewDetector(start time.Time, l Limits) *Detector {
	return &Detector{limits: l, started: start, lastMoved: start}
}

// Observe records one sample and returns the window to report once the tree is
// hung.
//
// A falling CPU or I/O total (which a job object should never report) counts as
// flat, so one bogus reading cannot hold a wedged tree open.
func (d *Detector) Observe(now time.Time, s Sample) (Window, time.Duration, bool) {
	if !s.OK {
		return Window{}, 0, false
	}
	// Only a window that waits for input can make a verdict.
	s.Windows = inputWindows(s.Windows)
	if len(s.Windows) == 0 {
		d.windowSince = time.Time{}
	} else if d.windowSince.IsZero() {
		d.windowSince = now
	}
	if !d.primed {
		d.primed, d.lastCPU, d.lastIO, d.lastMoved = true, s.CPU, s.IO, now
		return Window{}, 0, false
	}
	moved := s.CPU > d.lastCPU && s.CPU-d.lastCPU > d.limits.CPUNoise
	if s.IOKnown && s.IO > d.lastIO && s.IO-d.lastIO > d.limits.IONoise {
		moved = true
	}
	if moved {
		d.lastCPU, d.lastIO, d.lastMoved = s.CPU, s.IO, now
		return Window{}, 0, false
	}
	if now.Sub(d.started) < d.limits.MinRun {
		return Window{}, 0, false
	}
	idle := now.Sub(d.lastMoved)
	if idle < d.limits.IdleAfter || d.windowSince.IsZero() || now.Sub(d.windowSince) < d.limits.IdleAfter {
		return Window{}, 0, false
	}
	return pickWindow(s.Windows), idle, true
}

// pickWindow prefers a dialog, then the window with the most captured text.
func pickWindow(ws []Window) Window {
	best := ws[0]
	score := func(w Window) int {
		n := len(w.Texts) + len(w.Buttons)
		if w.Class == dialogClass {
			n += 1000
		}
		return n
	}
	for _, w := range ws[1:] {
		if score(w) > score(best) {
			best = w
		}
	}
	return best
}

// Watch samples p every l.Sample until ctx is done (nil) or the tree is hung, in
// which case it kills the tree through p and returns the verdict.
func Watch(ctx context.Context, p Probe, l Limits) *HangError {
	if p == nil || !l.Enabled() {
		return nil
	}
	ticker := time.NewTicker(l.Sample)
	defer ticker.Stop()
	return watch(ctx, p, l, time.Now, ticker.C)
}

func watch(ctx context.Context, p Probe, l Limits, now func() time.Time, tick <-chan time.Time) *HangError {
	d := NewDetector(now(), l)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick:
		}
		s := p.Sample()
		// The owner may have finished while we were sampling.
		if ctx.Err() != nil {
			return nil
		}
		if w, idle, hung := d.Observe(now(), s); hung {
			_ = p.Kill()
			return &HangError{Window: w, Idle: idle}
		}
	}
}
