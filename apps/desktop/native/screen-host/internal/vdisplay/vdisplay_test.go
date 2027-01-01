package vdisplay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"
)

func TestComputeSizeAndScale(t *testing.T) {
	w, h, s := ComputeSize(393, 852, 2)
	if w != 786 || h != 1704 || s != 2.0 {
		t.Fatalf("expected 786x1704 @ 2x, got %dx%d @ %.1fx", w, h, s)
	}

	// Landscape phone
	lw, lh, ls := ComputeSize(852, 393, 0)
	if lw != 1704 || lh != 786 || ls != 2.0 {
		t.Fatalf("expected 1704x786 @ 2x, got %dx%d @ %.1fx", lw, lh, ls)
	}

	// 1x non-HiDPI scale
	w1, h1, s1 := ComputeSize(393, 852, 1)
	if s1 != 1.0 || w1%2 != 0 || h1%2 != 0 {
		t.Fatalf("expected even 1x dimensions, got %dx%d @ %.1fx", w1, h1, s1)
	}

	// Invalid inputs fall back to default iPhone dimensions
	dw, dh, ds := ComputeSize(0, -10, -1)
	if dw != 786 || dh != 1704 || ds != 2.0 {
		t.Fatalf("expected default 786x1704 @ 2x, got %dx%d @ %.1fx", dw, dh, ds)
	}
}

func TestPlaceOriginAvoidsTopAndSideMonitors(t *testing.T) {
	main := Rect{X: 0, Y: 0, W: 1800, H: 1169}
	topMonitor := Rect{X: -153, Y: -1080, W: 1920, H: 1080} // Slice 0 §8.2 #6 G27H7Pro above Main

	for _, slot := range []int{0, 1} {
		x, y := PlaceOrigin(main, []Rect{topMonitor}, 786, 1704, slot)
		vd := Rect{X: float64(x), Y: float64(y), W: 786, H: 1704}
		if x != -786 {
			t.Fatalf("slot %d: expected x=-786 left of main, got x=%d", slot, x)
		}
		if y < 0 {
			t.Fatalf("slot %d: expected y>=0 (must not collide with top monitor), got y=%d", slot, y)
		}
		if RectsOverlap(vd, main) {
			t.Fatalf("slot %d: vd %+v overlaps main %+v", slot, vd, main)
		}
		if RectsOverlap(vd, topMonitor) {
			t.Fatalf("slot %d: vd %+v overlaps topMonitor %+v", slot, vd, topMonitor)
		}
	}

	// External monitor directly to the left of Main -> virtual display shifts further left with 0 overlap.
	leftMonitor := Rect{X: -1920, Y: 0, W: 1920, H: 1440}
	lx, ly := PlaceOrigin(main, []Rect{topMonitor, leftMonitor}, 786, 1704, 0)
	lvd := Rect{X: float64(lx), Y: float64(ly), W: 786, H: 1704}
	if lx != -1920-786 || ly != 0 {
		t.Fatalf("expected (-2706, 0) left of leftMonitor, got (%d, %d)", lx, ly)
	}
	for _, obs := range []Rect{main, topMonitor, leftMonitor} {
		if RectsOverlap(lvd, obs) {
			t.Fatalf("left-shifted vd %+v overlaps obstacle %+v", lvd, obs)
		}
	}

	// Dipping top monitor (extends to y=+80) -> shifts down cleanly to y=80 while staying adjacent to Main.
	dippingTop := Rect{X: -200, Y: -1000, W: 1920, H: 1080}
	dx, dy := PlaceOrigin(main, []Rect{dippingTop}, 786, 1704, 0)
	dvd := Rect{X: float64(dx), Y: float64(dy), W: 786, H: 1704}
	if dx != -786 || dy != 80 {
		t.Fatalf("expected (-786, 80) below dipping top monitor, got (%d, %d)", dx, dy)
	}
	if RectsOverlap(dvd, dippingTop) || RectsOverlap(dvd, main) {
		t.Fatalf("dipping-avoided vd %+v overlaps", dvd)
	}

	// Concurrent Slot 0 + Slot 1 during resize/rotation -> Slot 1 avoids Slot 0 AND topMonitor.
	slot0Rect := Rect{X: -786, Y: 0, W: 786, H: 1704}
	s1x, s1y := PlaceOrigin(main, []Rect{topMonitor, slot0Rect}, 1704, 786, 1)
	s1vd := Rect{X: float64(s1x), Y: float64(s1y), W: 1704, H: 786}
	for _, obs := range []Rect{main, topMonitor, slot0Rect} {
		if RectsOverlap(s1vd, obs) {
			t.Fatalf("concurrent slot 1 %+v overlaps %+v", s1vd, obs)
		}
	}
}

func TestSlotManagerFixedTwoSlots(t *testing.T) {
	sm := NewSlotManager()
	s0, err := sm.Acquire()
	if err != nil || s0 != 0 {
		t.Fatalf("expected slot 0, got %d err=%v", s0, err)
	}
	s1, err := sm.Acquire()
	if err != nil || s1 != 1 {
		t.Fatalf("expected slot 1, got %d err=%v", s1, err)
	}
	if _, err := sm.Acquire(); err == nil {
		t.Fatalf("expected error when both slots are in use")
	}
	if SlotSerial(0) != SerialBase || SlotSerial(1) != SerialBase+1 {
		t.Fatalf("unexpected fixed serials: %x, %x", SlotSerial(0), SlotSerial(1))
	}
	if SlotName(0) != "Vela Phone 1" || SlotName(1) != "Vela Phone 2" {
		t.Fatalf("unexpected slot names: %q, %q", SlotName(0), SlotName(1))
	}
	sm.Release(s0)
	sNext, err := sm.Acquire()
	if err != nil || sNext != 0 {
		t.Fatalf("expected freed slot 0, got %d err=%v", sNext, err)
	}
}

func TestIsHeadlessPlaceholderDetection(t *testing.T) {
	placeholderOnly := []DisplayRect{
		{ID: 1, Vendor: PlaceholderVendorID, Primary: true, Rect: Rect{0, 0, 1920, 1080}},
	}
	if !IsHeadless(placeholderOnly) {
		t.Fatalf("expected placeholder-only displays to be headless")
	}

	withPhysical := []DisplayRect{
		{ID: 1, Vendor: 0x0610, Primary: true, Rect: Rect{0, 0, 1800, 1169}},
	}
	if IsHeadless(withPhysical) {
		t.Fatalf("expected physical display to NOT be headless")
	}

	ownAndPlaceholder := []DisplayRect{
		{ID: 1, Vendor: PlaceholderVendorID, Rect: Rect{0, 0, 1920, 1080}},
		{ID: 4, Vendor: VendorID, Primary: true, Rect: Rect{0, 0, 786, 1704}},
	}
	if !IsHeadless(ownAndPlaceholder) {
		t.Fatalf("expected placeholder + own virtual display to be headless")
	}
}

func TestWindowEvacuateAndRestorePlans(t *testing.T) {
	main := Rect{X: 0, Y: 0, W: 1800, H: 1169}
	vd := Rect{X: -786, Y: 0, W: 786, H: 1704}

	preSnapshot := []WindowBounds{
		{ID: 101, PID: 500, Bounds: Rect{X: 100, Y: 80, W: 900, H: 600}},
		{ID: 202, PID: 600, Bounds: Rect{X: 200, Y: 100, W: 800, H: 500}},
	}

	// Window 101 was moved onto virtual display; window 303 is a brand new window on virtual display;
	// window 404 sits on a drifted rect matched via DisplayID=42 (post-rotation shift);
	// window 202 stayed on main but shifted slightly.
	current := []WindowBounds{
		{ID: 101, PID: 500, DisplayID: 42, Bounds: Rect{X: -786, Y: 25, W: 786, H: 1679}},
		{ID: 303, PID: 700, DisplayID: 42, Bounds: Rect{X: -700, Y: 100, W: 600, H: 1400}},
		{ID: 404, PID: 800, DisplayID: 42, Bounds: Rect{X: -2400, Y: 120, W: 600, H: 500}},
		{ID: 202, PID: 600, DisplayID: 1, Bounds: Rect{X: 240, Y: 120, W: 800, H: 500}},
	}

	evac := ComputeEvacuatePlan(current, preSnapshot, 42, vd, main)
	// Window 101 restores directly to pre-snapshot rect on main.
	if got := evac[500][101]; got != preSnapshot[0].Bounds {
		t.Fatalf("expected window 101 evacuated to original %+v, got %+v", preSnapshot[0].Bounds, got)
	}
	// New window 303 clamped inside main under 25pt menu bar.
	got303, ok := evac[700][303]
	if !ok {
		t.Fatalf("expected new window 303 to be evacuated from virtual display")
	}
	if !RectContainsCenter(got303, main) || got303.Y < 25 || got303.H > main.H-25 {
		t.Fatalf("expected window 303 clamped inside main, got %+v", got303)
	}
	// Window 404 on displayId=42 evacuated even though its bounds were outside stale vdRect.
	got404, ok := evac[800][404]
	if !ok || !RectContainsCenter(got404, main) {
		t.Fatalf("expected DisplayID-matched window 404 to be evacuated into main, got ok=%v rect=%+v", ok, got404)
	}
	// Window 202 was not on vd, so not in evacuate plan.
	if _, exists := evac[600]; exists {
		t.Fatalf("did not expect main-screen window 202 in evacuate plan")
	}

	// Post-teardown restore plan catches window 202's drift.
	afterTeardown := []WindowBounds{
		{ID: 101, PID: 500, Bounds: preSnapshot[0].Bounds},
		{ID: 202, PID: 600, Bounds: Rect{X: 240, Y: 120, W: 800, H: 500}},
	}
	restore := ComputeRestorePlan(preSnapshot, afterTeardown)
	if len(restore) != 1 || restore[600][202] != preSnapshot[1].Bounds {
		t.Fatalf("expected restore plan for drifted window 202, got %+v", restore)
	}
}

// Helper subprocess entrypoint for Manager lifecycle test (runs on any OS).
func TestHelperProcessVDisplay(t *testing.T) {
	if os.Getenv("VELA_TEST_VD_HELPER") != "1" {
		return
	}
	slot := 0
	_, _ = fmt.Sscan(os.Getenv("VELA_TEST_VD_SLOT"), &slot)
	initialX := -786.0
	if slot == 1 {
		// Simulate slot 1 initially placed left of slot 0 before slot 0 is torn down.
		initialX = -2490.0
	}
	info := Info{
		DisplayID:   uint32(90 + slot),
		Slot:        slot,
		Serial:      SlotSerial(slot),
		Name:        SlotName(slot),
		X:           initialX,
		Y:           float64(slot * 120),
		Width:       786,
		Height:      1704,
		PixelWidth:  1572,
		PixelHeight: 3408,
		Scale:       2,
	}
	_ = json.NewEncoder(os.Stdout).Encode(info)
	buf := make([]byte, 64)
	for {
		if _, err := os.Stdin.Read(buf); err != nil {
			os.Exit(0)
		}
	}
}

func TestManagerEnableReplaceDisableAndExternalExit(t *testing.T) {
	exitedCh := make(chan Info, 2)
	mgr := NewManager(ManagerOptions{
		BuildCmd: func(req Request, slot int) (*exec.Cmd, error) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestHelperProcessVDisplay$")
			cmd.Env = append(os.Environ(), "VELA_TEST_VD_HELPER=1", fmt.Sprintf("VELA_TEST_VD_SLOT=%d", slot))
			return cmd, nil
		},
		IsOnline: func(_ uint32) bool { return false },
		ProbeBounds: func(_ context.Context, displayID uint32) (Rect, bool) {
			if displayID == 91 {
				// WindowServer snaps slot 1 back adjacent to Main after slot 0 vanishes.
				return Rect{X: -1704, Y: 0, W: 1704, H: 786}, true
			}
			return Rect{}, false
		},
		OnExited: func(info Info) { exitedCh <- info },
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	info0, err := mgr.Enable(ctx, Request{Width: 393, Height: 852, Scale: 2})
	if err != nil {
		t.Fatalf("Enable slot 0 failed: %v", err)
	}
	if info0.DisplayID != 90 || info0.Slot != 0 {
		t.Fatalf("unexpected info0: %+v", info0)
	}

	// Idempotent Enable with same size returns existing display without spawning a new slot.
	same, err := mgr.Enable(ctx, Request{Width: 393, Height: 852, Scale: 2})
	if err != nil || same.DisplayID != info0.DisplayID {
		t.Fatalf("expected idempotent reuse of display 90, got %+v err=%v", same, err)
	}

	// Landscape shape replaces onto slot 1, tears down slot 0, and refreshes live post-teardown bounds.
	info1, err := mgr.Enable(ctx, Request{Width: 852, Height: 393, Scale: 2})
	if err != nil {
		t.Fatalf("Enable slot 1 failed: %v", err)
	}
	if info1.DisplayID != 91 || info1.Slot != 1 {
		t.Fatalf("unexpected info1: %+v", info1)
	}
	if info1.X != -1704 || info1.Y != 0 || info1.Width != 1704 || info1.Height != 786 {
		t.Fatalf("expected post-replacement live bounds (-1704, 0, 1704x786), got %+v", info1)
	}
	if active, ok := mgr.Active(); !ok || active.X != -1704 {
		t.Fatalf("expected mgr.Active() to hold refreshed bounds, got ok=%v info=%+v", ok, active)
	}

	if err := mgr.Disable(); err != nil {
		t.Fatalf("Disable failed: %v", err)
	}
	if _, ok := mgr.Active(); ok {
		t.Fatalf("expected no active virtual display after Disable")
	}
}

func TestRunHelperMainExitsImmediatelyOnClosedStdinBeforeDisplayCreate(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin-only startup EOF cancellation test")
	}
	var out bytes.Buffer
	t0 := time.Now()
	code := RunHelperMain([]string{"--w", "393", "--h", "852", "--scale", "2", "--slot", "0"}, bytes.NewReader(nil), &out)
	elapsed := time.Since(t0)
	if code != 0 {
		t.Fatalf("expected immediate exit code 0 on pre-closed stdin EOF, got %d (out=%q)", code, out.String())
	}
	if elapsed > 1*time.Second {
		t.Fatalf("helper took too long (%v) to abort on pre-closed stdin EOF", elapsed)
	}
}

func TestSelectFrontWindowToBringAndMoveOnto(t *testing.T) {
	vd := Rect{X: -786, Y: 0, W: 786, H: 1704}
	wins := []WindowBounds{
		// Tiny floating helper palette must be ignored.
		{ID: 10, PID: 1, DisplayID: 1, Bounds: Rect{X: 50, Y: 50, W: 180, H: 90}},
		// Background real window.
		{ID: 11, PID: 2, DisplayID: 1, Bounds: Rect{X: 100, Y: 100, W: 1000, H: 700}, Focused: false},
		// Focused real window on main display.
		{ID: 12, PID: 3, DisplayID: 1, Bounds: Rect{X: 200, Y: 120, W: 900, H: 600}, Focused: true},
	}

	chosen, target, ok := SelectFrontWindowToBring(wins, 42, vd)
	if !ok || chosen.ID != 12 {
		t.Fatalf("expected focused real window 12 selected, got ok=%v win=%+v", ok, chosen)
	}
	wantFill := Rect{X: -786, Y: 25, W: 786, H: 1679}
	if target != wantFill {
		t.Fatalf("expected fill rect %+v, got %+v", wantFill, target)
	}

	// If a real window already fills vd, SelectFrontWindowToBring returns ok=false.
	alreadyFilled := []WindowBounds{
		{ID: 12, PID: 3, DisplayID: 42, Bounds: wantFill, Focused: true},
	}
	if _, _, ok := SelectFrontWindowToBring(alreadyFilled, 42, vd); ok {
		t.Fatalf("expected no move when a real window already fills virtual display")
	}

	// ComputeMoveOntoRect moves a real window on main display to fill vd, and skips windows already on vd.
	moveRect, shouldMove := ComputeMoveOntoRect(wins[1], 42, vd)
	if !shouldMove || moveRect != wantFill {
		t.Fatalf("expected move onto fill %+v, got shouldMove=%v rect=%+v", wantFill, shouldMove, moveRect)
	}
	if _, shouldMove := ComputeMoveOntoRect(alreadyFilled[0], 42, vd); shouldMove {
		t.Fatalf("expected no move for window already on virtual display")
	}
}

func TestKeepPlacedLoopBackoffAndSteadyBound(t *testing.T) {
	// Steady state: backs off 3s -> 6s -> 12s -> 24s -> 48s and exits after 5 clean checks (0 infinite loop).
	var waits []time.Duration
	probes := 0
	KeepPlacedLoop(
		context.Background(),
		3*time.Second,
		60*time.Second,
		3,
		5,
		func(_ context.Context, d time.Duration) bool {
			waits = append(waits, d)
			return true
		},
		func() (bool, bool) {
			probes++
			return false, true
		},
	)
	wantWaits := []time.Duration{
		3 * time.Second,
		6 * time.Second,
		12 * time.Second,
		24 * time.Second,
		48 * time.Second,
	}
	if probes != 5 || len(waits) != len(wantWaits) {
		t.Fatalf("expected exactly 5 bounded probes, got probes=%d waits=%v", probes, waits)
	}
	for i := range wantWaits {
		if waits[i] != wantWaits[i] {
			t.Fatalf("wait[%d] = %v, want %v (all=%v)", i, waits[i], wantWaits[i], waits)
		}
	}

	// Drift fix resets backoff to 3s and enforces maxFixes ceiling.
	waits = nil
	fixCalls := 0
	KeepPlacedLoop(
		context.Background(),
		3*time.Second,
		60*time.Second,
		2,
		5,
		func(_ context.Context, d time.Duration) bool {
			waits = append(waits, d)
			return true
		},
		func() (bool, bool) {
			fixCalls++
			return true, true
		},
	)
	if fixCalls != 2 || len(waits) != 2 || waits[0] != 3*time.Second || waits[1] != 3*time.Second {
		t.Fatalf("expected 2 fixes at 3s interval, got fixCalls=%d waits=%v", fixCalls, waits)
	}
}
