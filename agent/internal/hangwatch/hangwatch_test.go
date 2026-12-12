package hangwatch

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

var testLimits = Limits{Sample: time.Second, MinRun: 10 * time.Second, IdleAfter: 20 * time.Second, CPUNoise: 150 * time.Millisecond, IONoise: 1 << 20}

var sevenZip = Window{PID: 42, Exe: "Un.exe", Class: "#32770", Title: "7-Zip Uninstall", Texts: []string{"Uninstall from:"}, Buttons: []string{"Uninstall", "Cancel"}}

// fakeProbe returns scripted samples; the last one repeats.
type fakeProbe struct {
	mu      sync.Mutex
	samples []Sample
	i       int
	kills   int
}

func (p *fakeProbe) Sample() Sample {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.samples[p.i]
	if p.i < len(p.samples)-1 {
		p.i++
	}
	return s
}

func (p *fakeProbe) Kill() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.kills++
	return nil
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// runWatch drives watch with n ticks, advancing the clock one Sample per tick.
func runWatch(t *testing.T, p Probe, n int) *HangError {
	t.Helper()
	clock := &fakeClock{now: time.Unix(1000, 0)}
	tick := make(chan time.Time)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := make(chan *HangError, 1)
	go func() { out <- watch(ctx, p, testLimits, clock.Now, tick) }()
	for i := 0; i < n; i++ {
		clock.mu.Lock()
		clock.now = clock.now.Add(testLimits.Sample)
		clock.mu.Unlock()
		select {
		case tick <- clock.Now():
		case h := <-out:
			return h
		}
	}
	cancel()
	return <-out
}

func flat(windows ...Window) Sample {
	return Sample{OK: true, CPU: 300 * time.Millisecond, IO: 5000, IOKnown: true, Windows: windows}
}

func TestWatchFiresOnFlatTreeWithWindowAndKillsOnce(t *testing.T) {
	p := &fakeProbe{samples: []Sample{flat(sevenZip)}}
	h := runWatch(t, p, 60)
	if h == nil {
		t.Fatal("expected a hang verdict")
	}
	if p.kills != 1 {
		t.Fatalf("expected exactly one kill, got %d", p.kills)
	}
	want := "Un.exe is waiting for input on a hidden window: '7-Zip Uninstall: Uninstall from:' [buttons: Uninstall, Cancel]"
	if h.Error() != want {
		t.Fatalf("Error() =\n%q\nwant\n%q", h.Error(), want)
	}
	if h.Idle < testLimits.IdleAfter {
		t.Fatalf("idle %s below IdleAfter", h.Idle)
	}
}

func TestWatchNeverFiresWithoutAWindow(t *testing.T) {
	p := &fakeProbe{samples: []Sample{flat()}}
	if h := runWatch(t, p, 600); h != nil {
		t.Fatalf("no window must never fire, got %v", h)
	}
	if p.kills != 0 {
		t.Fatal("must not kill")
	}
}

func TestWatchNeverFiresWhileCPURises(t *testing.T) {
	var samples []Sample
	for i := 0; i < 200; i++ {
		s := flat(sevenZip)
		s.CPU = time.Duration(i) * time.Second
		samples = append(samples, s)
	}
	p := &fakeProbe{samples: samples}
	if h := runWatch(t, p, 199); h != nil {
		t.Fatalf("a working tree must not fire, got %v", h)
	}
}

func TestWatchNeverFiresWhileIORises(t *testing.T) {
	var samples []Sample
	for i := 0; i < 200; i++ {
		s := flat(sevenZip)
		s.IO = uint64(i) * (4 << 20)
		samples = append(samples, s)
	}
	if h := runWatch(t, &fakeProbe{samples: samples}, 199); h != nil {
		t.Fatalf("a downloading tree must not fire, got %v", h)
	}
}

func TestWatchIgnoresSamplesThatAreNotOK(t *testing.T) {
	p := &fakeProbe{samples: []Sample{{OK: false, Windows: []Window{sevenZip}}}}
	if h := runWatch(t, p, 200); h != nil {
		t.Fatalf("unreadable samples must not fire, got %v", h)
	}
}

func TestWatchReturnsNilOnCancel(t *testing.T) {
	p := &fakeProbe{samples: []Sample{flat(sevenZip)}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if h := watch(ctx, p, testLimits, time.Now, make(chan time.Time)); h != nil {
		t.Fatalf("expected nil on cancel, got %v", h)
	}
	if p.kills != 0 {
		t.Fatal("cancel must not kill")
	}
}

func TestWatchDisabledOrNilProbe(t *testing.T) {
	if Watch(context.Background(), nil, testLimits) != nil {
		t.Fatal("nil probe must return nil")
	}
	if Watch(context.Background(), &fakeProbe{samples: []Sample{flat(sevenZip)}}, Limits{}) != nil {
		t.Fatal("zero limits must return nil")
	}
}

func TestDetectorRules(t *testing.T) {
	start := time.Unix(0, 0)
	at := func(s int) time.Time { return start.Add(time.Duration(s) * time.Second) }

	t.Run("not inside MinRun", func(t *testing.T) {
		d := NewDetector(start, Limits{Sample: time.Second, MinRun: time.Hour, IdleAfter: time.Second})
		for s := 1; s < 100; s++ {
			if _, _, hung := d.Observe(at(s), flat(sevenZip)); hung {
				t.Fatalf("fired at %ds inside MinRun", s)
			}
		}
	})

	t.Run("window must persist for the whole idle span", func(t *testing.T) {
		d := NewDetector(start, testLimits)
		for s := 1; s <= 40; s++ {
			if _, _, hung := d.Observe(at(s), flat()); hung {
				t.Fatal("fired without a window")
			}
		}
		// CPU has been flat for 39s; a window that just appeared is not enough.
		if _, _, hung := d.Observe(at(41), flat(sevenZip)); hung {
			t.Fatal("a window seen once must not fire")
		}
		fired := 0
		for s := 42; s <= 70; s++ {
			if _, _, hung := d.Observe(at(s), flat(sevenZip)); hung {
				fired = s
				break
			}
		}
		if fired != 61 {
			t.Fatalf("expected the verdict once the window had been up for IdleAfter (at 61s), got %d", fired)
		}
	})

	t.Run("a falling CPU value counts as flat", func(t *testing.T) {
		d := NewDetector(start, testLimits)
		d.Observe(at(1), Sample{OK: true, CPU: 5 * time.Second, Windows: []Window{sevenZip}})
		var hung bool
		for s := 2; s <= 40 && !hung; s++ {
			_, _, hung = d.Observe(at(s), Sample{OK: true, CPU: time.Second, Windows: []Window{sevenZip}})
		}
		if !hung {
			t.Fatal("a decreasing CPU total must be read as flat")
		}
	})

	t.Run("prefers a dialog", func(t *testing.T) {
		other := Window{PID: 7, Exe: "setup.exe", Class: "Main", Title: "Setup", Texts: []string{"a", "b", "c"}}
		if got := pickWindow([]Window{other, sevenZip}); got.Class != "#32770" {
			t.Fatalf("expected the #32770 dialog, got %+v", got)
		}
	})
}

func TestHangErrorFormats(t *testing.T) {
	cases := []struct {
		w    Window
		want string
	}{
		{Window{Exe: "a.exe", Title: "T"}, "a.exe is waiting for input on a hidden window: 'T'"},
		{Window{Exe: "a.exe", Texts: []string{"x", "y"}}, "a.exe is waiting for input on a hidden window: 'x / y'"},
		{Window{PID: 9, Title: "T", Texts: []string{"x"}}, "process 9 is waiting for input on a hidden window: 'T: x'"},
	}
	for _, c := range cases {
		if got := (&HangError{Window: c.w}).Error(); got != c.want {
			t.Errorf("got %q want %q", got, c.want)
		}
	}
}

func TestSanitizeTextStripsControlAndBidiAndCaps(t *testing.T) {
	in := "Are\r\n you‮ sure?\x00\t⁦ok⁩"
	if got := SanitizeText(in, 0); got != "Are you sure? ok" {
		t.Fatalf("got %q", got)
	}
	long := strings.Repeat("é", 500)
	got := SanitizeText(long, MaxTextRunes)
	if n := len([]rune(got)); n != MaxTextRunes+1 || !strings.HasSuffix(got, "…") {
		t.Fatalf("expected %d runes plus an ellipsis, got %d (%q...)", MaxTextRunes, n, got[:10])
	}
	if SanitizeText("   ", 10) != "" {
		t.Fatal("whitespace only must sanitize to empty")
	}
}

// Real GWL_STYLE of the Linphone NSIS uninstall dialog seen on the session-0
// service desktop, where IsWindowVisible was false for it.
func TestStyleVisible(t *testing.T) {
	if !styleVisible(0x94C801C5) {
		t.Error("dialog with WS_VISIBLE must count as shown")
	}
	if styleVisible(0x84C801C5) {
		t.Error("dialog without WS_VISIBLE must stay ignored")
	}
}

func TestDetectorIgnoresWindowsThatDoNotWaitForInput(t *testing.T) {
	// A "silent" installer's progress window (Inno /SILENT, msiexec /qb) can sit
	// idle on a stalled download or the _MSIExecute mutex: no verdict, ever.
	start := time.Unix(0, 0)
	progress := Window{PID: 7, Exe: "msiexec.exe", Class: "MsiDialogCloseClass", Title: "Foo", Texts: []string{"Please wait"}}
	d := NewDetector(start, testLimits)
	for s := 1; s <= 200; s++ {
		if _, _, hung := d.Observe(start.Add(time.Duration(s)*time.Second), flat(progress)); hung {
			t.Fatalf("a progress-only window fired at %ds", s)
		}
	}
	// A non-dialog window with a button still counts, and is what is reported.
	prompt := Window{PID: 7, Exe: "setup.exe", Class: "Main", Title: "Setup", Buttons: []string{"OK"}}
	d = NewDetector(start, testLimits)
	var got Window
	hung := false
	for s := 1; s <= 60 && !hung; s++ {
		got, _, hung = d.Observe(start.Add(time.Duration(s)*time.Second), flat(progress, prompt))
	}
	if !hung || got.Title != "Setup" {
		t.Fatalf("hung = %v, window = %+v; want the window with a button", hung, got)
	}
}

// fakeTree is a parent/style lookup for shownUpTo: 1 is the dialog, 2 a
// wizard page under it, 3 a control on that page.
type fakeTree struct {
	parent map[uintptr]uintptr
	style  map[uintptr]uintptr
}

func (f fakeTree) parentOf(h uintptr) uintptr { return f.parent[h] }
func (f fakeTree) styleOf(h uintptr) uintptr  { return f.style[h] }

func TestShownUpToWalksToTheDialog(t *testing.T) {
	const visible, hidden = 0x94C801C5, 0x84C801C5
	tree := func(page uintptr) fakeTree {
		return fakeTree{
			parent: map[uintptr]uintptr{3: 2, 2: 1},
			// The dialog's own style must not matter: enumTreeWindows judged it.
			style: map[uintptr]uintptr{1: hidden, 2: page, 3: visible},
		}
	}
	if f := tree(hidden); shownUpTo(3, 1, f.parentOf, f.styleOf) {
		t.Error("a visible control on a hidden page must be excluded")
	}
	if f := tree(visible); !shownUpTo(3, 1, f.parentOf, f.styleOf) {
		t.Error("a visible control on a visible page must be included")
	}
	if f := tree(visible); shownUpTo(3, 9, f.parentOf, f.styleOf) {
		t.Error("a chain that never reaches the dialog must be excluded")
	}
	cycle := fakeTree{parent: map[uintptr]uintptr{3: 2, 2: 3}, style: map[uintptr]uintptr{2: visible, 3: visible}}
	if shownUpTo(3, 1, cycle.parentOf, cycle.styleOf) {
		t.Error("a parent cycle must end in exclusion, not a hang")
	}
}
