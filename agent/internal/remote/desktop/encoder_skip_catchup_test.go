package desktop

import "testing"

// fork: idle catch-up for an encoder that skips frames (OpenH264 with frame
// skipping). skipEncoderSim drops the next `skipNext` encodes, as rate control
// does after a burst, then emits every frame.
type skipEncoderSim struct {
	skipNext int
}

func (e *skipEncoderSim) encode(id int) int {
	if e.skipNext > 0 {
		e.skipNext--
		return -1
	}
	return id
}

type skipRig struct {
	enc      skipEncoderSim
	cu       skipCatchUp
	lastReal int
	shown    int
	refeeds  int
}

func (r *skipRig) capture(id int) {
	r.lastReal = id
	out := r.enc.encode(id)
	r.cu.noteFrame(out >= 0)
	if out >= 0 {
		r.shown = out
	}
}

func (r *skipRig) idle() {
	if !r.cu.startRefeed() {
		return
	}
	r.refeeds++
	out := r.enc.encode(r.lastReal)
	r.cu.noteRefeed(out >= 0)
	if out >= 0 {
		r.shown = out
	}
}

func TestSkipCatchUp_SkippedFrameConvergesOnStaticScreen(t *testing.T) {
	r := &skipRig{}
	r.capture(1)
	r.enc.skipNext = 3
	r.capture(2) // skipped: a context menu that never reaches the viewer
	if r.shown != 1 {
		t.Fatalf("precondition: skipped frame must not be shown, shown=%d", r.shown)
	}
	for i := 0; i < 100; i++ {
		r.idle()
	}
	if r.shown != 2 {
		t.Fatalf("viewer shows frame %d after idle, want the skipped newest frame 2", r.shown)
	}
	if r.refeeds != 3 {
		t.Fatalf("refeeds = %d, want 3 (two more skips, then the frame comes out); a static screen must stop costing encodes", r.refeeds)
	}
}

func TestSkipCatchUp_NoRefeedWhenFrameEmitted(t *testing.T) {
	r := &skipRig{}
	for id := 1; id <= 5; id++ {
		r.capture(id)
	}
	for i := 0; i < 10; i++ {
		r.idle()
	}
	if r.refeeds != 0 {
		t.Fatalf("refeeds = %d for an encoder that emitted every frame, want 0", r.refeeds)
	}
}

func TestSkipCatchUp_BudgetBoundsAStuckEncoder(t *testing.T) {
	r := &skipRig{}
	r.enc.skipNext = 1 << 30 // never emits
	r.capture(1)
	for i := 0; i < 100; i++ {
		r.idle()
	}
	if r.refeeds != maxIdleCatchUpRefeeds {
		t.Fatalf("refeeds = %d, want the budget %d", r.refeeds, maxIdleCatchUpRefeeds)
	}
	// A new captured frame renews the budget.
	r.capture(2)
	r.idle()
	if r.refeeds != maxIdleCatchUpRefeeds+1 {
		t.Fatalf("a new frame did not renew the refeed budget (refeeds=%d)", r.refeeds)
	}
}

func TestSkipCatchUp_ClearForgetsOwedFrame(t *testing.T) {
	var cu skipCatchUp
	cu.noteFrame(false)
	cu.clear()
	if cu.startRefeed() {
		t.Fatalf("a cleared catch-up still wanted a refeed")
	}
}

// An OpenH264 encoder that has not been initialised (or whose library is not
// loaded) has nothing to catch up and must not touch the codec.
func TestOpenH264CatchUpIdle_NoopWithoutRetainedFrame(t *testing.T) {
	e := &openH264Encoder{}
	if out, err := e.CatchUpIdle(); out != nil || err != nil {
		t.Fatalf("CatchUpIdle() = (%v, %v), want (nil, nil)", out, err)
	}
	var _ optionalIdleCatchUp = e
}
