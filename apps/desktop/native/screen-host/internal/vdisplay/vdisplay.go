package vdisplay

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"
)

const (
	// VendorID, ProductID, and SerialBase identify Vela's virtual displays.
	// Using 2 fixed serial slots prevents unbounded ColorSync profile accumulation
	// under /Library/ColorSync/Profiles/Displays.
	VendorID            uint32 = 0x5645     // "VE"
	ProductID           uint32 = 0x0010
	SerialBase          uint32 = 0x56454C41 // "VELA" (+ slot 0..1)
	PlaceholderVendorID uint32 = 0x756e6b6e // 'unkn' WindowServer headless placeholder

	Slots     = 2
	MaxPixels = 4096

	DefaultPhoneWidth  = 393.0
	DefaultPhoneHeight = 852.0
	DefaultScale       = 2.0

	shortMin = 720.0
	shortMax = 1200.0

	// HelperArg invokes the short-lived virtual display subprocess.
	HelperArg = "--virtual-display-helper"
	// ProbeArg prints WindowServer's live display arrangement from a fresh process.
	ProbeArg = "--virtual-display-probe"
)

// ErrUnsupported indicates virtual displays cannot be created on this OS/host.
var ErrUnsupported = errors.New("virtual displays are only supported on macOS 12+")

// ErrMainDisplayStolen indicates macOS repeatedly promoted the virtual display
// to Main; the helper gives up cleanly so the host falls back to the Mac's own display.
var ErrMainDisplayStolen = errors.New("macOS repeatedly promoted the virtual display to Main; falling back to physical display")

// ErrShapeChanged indicates the requested aspect ratio requires spawning a new
// virtual display on the alternate slot.
var ErrShapeChanged = errors.New("virtual display aspect ratio changed; respawn required")

// Rect is a CoreGraphics top-left-origin display/window rectangle in logical points.
type Rect struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

// DisplayRect describes an active macOS display observed from WindowServer.
type DisplayRect struct {
	ID      uint32 `json:"id"`
	Vendor  uint32 `json:"vendor"`
	Primary bool   `json:"primary"`
	Rect    Rect   `json:"rect"`
}

// ProbeSnapshot is emitted by --virtual-display-probe from a fresh process
// (since a non-AppKit process caches its initial CoreGraphics arrangement).
type ProbeSnapshot struct {
	MainID   uint32        `json:"mainId"`
	Displays []DisplayRect `json:"displays"`
}

// FindDisplay looks up a display by ID in the probe snapshot.
func (s ProbeSnapshot) FindDisplay(id uint32) (DisplayRect, bool) {
	for _, d := range s.Displays {
		if d.ID == id {
			return d, true
		}
	}
	return DisplayRect{}, false
}

// Info describes a live virtual display created by the helper subprocess.
type Info struct {
	DisplayID   uint32  `json:"displayId"`
	Slot        int     `json:"slot"`
	Serial      uint32  `json:"serial"`
	Name        string  `json:"name"`
	X           float64 `json:"x"`
	Y           float64 `json:"y"`
	Width       float64 `json:"width"`
	Height      float64 `json:"height"`
	PixelWidth  int     `json:"pixelWidth,omitempty"`
	PixelHeight int     `json:"pixelHeight,omitempty"`
	Scale       float64 `json:"scale"`
	Alone       bool    `json:"alone,omitempty"`
	Error       string  `json:"error,omitempty"`
}

// Request specifies desired phone-aspect virtual display parameters.
type Request struct {
	Width  int
	Height int
	Scale  float64
}

// WindowBounds records a single layer-0 window's position for snapshot & restore.
type WindowBounds struct {
	ID        uint32
	PID       int32
	DisplayID uint32
	Bounds    Rect
	Focused   bool
}

// SlotName returns the human-readable display name for slot 0 or 1.
func SlotName(slot int) string {
	return fmt.Sprintf("Vela Phone %d", slot+1)
}

// SlotSerial returns the fixed CoreGraphics serial number for slot 0 or 1.
func SlotSerial(slot int) uint32 {
	if slot < 0 || slot >= Slots {
		slot = 0
	}
	return SerialBase + uint32(slot)
}

// NormalizeScale clamps requested scale to 1.0 or 2.0 (default 2.0 HiDPI).
func NormalizeScale(scale float64) float64 {
	if scale <= 0 || math.IsNaN(scale) || math.IsInf(scale, 0) {
		return DefaultScale
	}
	if scale < 1.5 {
		return 1.0
	}
	return 2.0
}

// ComputeSize computes even logical Mac points matching phoneW x phoneH aspect ratio
// at the normalized scale (default 2x HiDPI), keeping pixels <= MaxPixels (4096).
// Example: 393x852 @ 2x -> 786x1704 logical points (1572x3408 native pixels).
func ComputeSize(phoneW, phoneH, scale float64) (w, h int, actualScale float64) {
	actualScale = NormalizeScale(scale)
	if phoneW <= 0 || phoneH <= 0 || math.IsNaN(phoneW) || math.IsNaN(phoneH) || math.IsInf(phoneW, 0) || math.IsInf(phoneH, 0) {
		phoneW = DefaultPhoneWidth
		phoneH = DefaultPhoneHeight
	}
	short, long := phoneW, phoneH
	if short > long {
		short, long = long, short
	}
	ratio := long / short
	s := min(max(short*2, shortMin), shortMax)
	l := s * ratio
	if limit := float64(MaxPixels) / actualScale; l > limit {
		s, l = limit/ratio, limit
	}
	even := func(v float64) int { return max(2, int(v+0.5)&^1) }
	if phoneW <= phoneH {
		return even(s), even(l), actualScale
	}
	return even(l), even(s), actualScale
}

// SameShape reports whether logical w x h matches phoneW x phoneH within 2%.
func SameShape(w, h int, phoneW, phoneH float64) bool {
	if w <= 0 || h <= 0 || phoneW <= 0 || phoneH <= 0 {
		return false
	}
	a, b := float64(w)/float64(h), phoneW/phoneH
	d := a/b - 1
	return d < 0.02 && d > -0.02
}

var fitFactors = [...]float64{1.0, 1.3, 1.6}

// Modes lists the primary (w, h) mode first plus distinct same-aspect sibling modes
// so in-place HiDPI scaling changes do not require tearing down the display.
func Modes(w, h int, scale float64) [][2]int {
	if w <= 0 || h <= 0 {
		return nil
	}
	out := [][2]int{{w, h}}
	seen := map[[2]int]bool{{w, h}: true}
	bw, bh := float64(w)/2, float64(h)/2
	for _, from := range fitFactors {
		for _, to := range fitFactors {
			if from == to {
				continue
			}
			f := to / from
			cw, ch, _ := ComputeSize(bw*f, bh*f, scale)
			if cw == 0 || !SameShape(cw, ch, float64(w), float64(h)) {
				continue
			}
			k := [2]int{cw, ch}
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
	}
	return out
}

// RectsOverlap reports whether two rectangles have strictly positive area intersection
// (touching edges do NOT count as overlapping).
func RectsOverlap(a, b Rect) bool {
	if a.W <= 0 || a.H <= 0 || b.W <= 0 || b.H <= 0 {
		return false
	}
	return a.X < b.X+b.W && b.X < a.X+a.W && a.Y < b.Y+b.H && b.Y < a.Y+a.H
}

// PlaceOrigin computes a collision-free top-left origin (x, y) for a virtual
// display of logical size (w, h) on the left side of mainRect.
//
// Invariants (Slice 0 §8.2 #6):
//  1. Never modifies mainRect or any display in others.
//  2. Places strictly to the left of mainRect (x <= mainRect.X - w) and with
//     y >= mainRect.Y (never using negative y = mainY - h that collides with
//     external monitors stacked above Main such as G27H7Pro at y = -1080).
//  3. Dynamically checks every obstacle rectangle in obstacles (main + all
//     other active displays) and shifts down (while staying vertically adjacent
//     to main) or further left past the leftmost overlapping obstacle until
//     guaranteed 0 overlap.
func PlaceOrigin(mainRect Rect, others []Rect, w, h, slot int) (int, int) {
	obstacles := make([]Rect, 0, len(others)+1)
	if mainRect.W > 0 && mainRect.H > 0 {
		obstacles = append(obstacles, mainRect)
	}
	for _, r := range others {
		if r.W > 0 && r.H > 0 {
			obstacles = append(obstacles, r)
		}
	}

	baseX := int(math.Round(mainRect.X)) - w
	baseY := int(math.Round(mainRect.Y))
	if slot == 1 {
		baseY += 120
	}

	overlapsAny := func(x, y int) (bool, []Rect) {
		cand := Rect{X: float64(x), Y: float64(y), W: float64(w), H: float64(h)}
		var hits []Rect
		for _, obs := range obstacles {
			if RectsOverlap(cand, obs) {
				hits = append(hits, obs)
			}
		}
		return len(hits) > 0, hits
	}

	x, y := baseX, baseY
	hit, hits := overlapsAny(x, y)
	if !hit {
		return x, y
	}

	// First try shifting y downward past any shallow overlapping top obstacle
	// while remaining adjacent to mainRect's left edge.
	if mainRect.H > 0 {
		tryY := y
		for step := 0; step <= len(obstacles); step++ {
			maxBottom := float64(tryY)
			for _, obs := range hits {
				if obs.Y+obs.H > maxBottom {
					maxBottom = obs.Y + obs.H
				}
			}
			nextY := int(math.Ceil(maxBottom))
			if nextY <= tryY || float64(nextY) >= mainRect.Y+mainRect.H {
				break
			}
			tryY = nextY
			hit, hits = overlapsAny(baseX, tryY)
			if !hit {
				return baseX, tryY
			}
		}
	}

	// Otherwise shift strictly left of the leftmost overlapping obstacle while
	// keeping y = baseY (>= mainRect.Y). Each step strictly decreases x so the
	// loop terminates in at most len(obstacles)+1 iterations with 0 overlap.
	x, y = baseX, baseY
	for step := 0; step <= len(obstacles)+1; step++ {
		hit, hits = overlapsAny(x, y)
		if !hit {
			return x, y
		}
		minX := hits[0].X
		for _, obs := range hits[1:] {
			if obs.X < minX {
				minX = obs.X
			}
		}
		nextX := int(math.Floor(minX)) - w
		if nextX >= x {
			nextX = x - w
		}
		x = nextX
	}
	return x, y
}

// IsHeadless reports whether the Mac has no physical or third-party display:
// only WindowServer's 'unkn' placeholder (0x756e6b6e) or Vela's own virtual displays.
func IsHeadless(displays []DisplayRect) bool {
	for _, d := range displays {
		if d.Vendor != PlaceholderVendorID && d.Vendor != VendorID {
			return false
		}
	}
	return true
}

// OwnMainDisplay picks the non-Vela main display (or first non-Vela display if
// Vela's virtual display temporarily became Main).
func OwnMainDisplay(mainID uint32, displays []DisplayRect) (DisplayRect, bool) {
	for _, d := range displays {
		if d.ID == mainID && d.Vendor != VendorID {
			return d, true
		}
	}
	for _, d := range displays {
		if d.Vendor != VendorID {
			return d, true
		}
	}
	return DisplayRect{}, false
}

// SlotManager alternates between the 2 fixed serial slots so a replacement
// virtual display never collides with an outgoing display's serial.
type SlotManager struct {
	mu      sync.Mutex
	inUse   [Slots]bool
	lastIdx int
}

// NewSlotManager creates a 2-slot manager starting at slot 0.
func NewSlotManager() *SlotManager {
	return &SlotManager{lastIdx: Slots - 1}
}

// Acquire returns a free slot index (0 or 1) and marks it in use.
func (m *SlotManager) Acquire() (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := 1; i <= Slots; i++ {
		idx := (m.lastIdx + i) % Slots
		if !m.inUse[idx] {
			m.inUse[idx] = true
			m.lastIdx = idx
			return idx, nil
		}
	}
	return -1, errors.New("all virtual display serial slots are currently in use")
}

// Release marks slot free.
func (m *SlotManager) Release(slot int) {
	if slot < 0 || slot >= Slots {
		return
	}
	m.mu.Lock()
	m.inUse[slot] = false
	m.mu.Unlock()
}

// RectContainsCenter reports whether the center of inner lies inside outer.
func RectContainsCenter(inner, outer Rect) bool {
	if outer.W <= 0 || outer.H <= 0 {
		return false
	}
	cx := inner.X + inner.W/2
	cy := inner.Y + inner.H/2
	return cx >= outer.X && cx < outer.X+outer.W && cy >= outer.Y && cy < outer.Y+outer.H
}

// ComputeEvacuatePlan computes target rectangles for all windows currently on
// the virtual display (matched by DisplayID or center inside vdRect) before
// vdRect is destroyed.
// If a window existed in preSnapshot (taken before the virtual display was created)
// and its original rect was NOT on vdRect, it is restored directly to its original
// bounds; otherwise it is clamped safely inside mainRect under the 25pt menu bar.
func ComputeEvacuatePlan(current []WindowBounds, preSnapshot []WindowBounds, vdID uint32, vdRect, mainRect Rect) map[int32]map[uint32]Rect {
	origByID := make(map[uint32]Rect, len(preSnapshot))
	for _, w := range preSnapshot {
		origByID[w.ID] = w.Bounds
	}
	plan := map[int32]map[uint32]Rect{}
	for _, w := range current {
		onVD := (vdID != 0 && w.DisplayID == vdID) || RectContainsCenter(w.Bounds, vdRect)
		if !onVD {
			continue
		}
		var target Rect
		if orig, ok := origByID[w.ID]; ok && !RectContainsCenter(orig, vdRect) && orig.W > 0 && orig.H > 0 {
			target = orig
		} else {
			if mainRect.W <= 0 || mainRect.H <= 25 {
				continue
			}
			target = w.Bounds
			target.W = min(target.W, mainRect.W)
			target.H = min(target.H, mainRect.H-25)
			relX := max(0, w.Bounds.X-vdRect.X)
			relY := max(0, w.Bounds.Y-vdRect.Y)
			target.X = mainRect.X + min(relX, max(0, mainRect.W-target.W))
			target.Y = mainRect.Y + 25 + min(relY, max(0, mainRect.H-25-target.H))
		}
		if plan[w.PID] == nil {
			plan[w.PID] = map[uint32]Rect{}
		}
		plan[w.PID][w.ID] = target
	}
	return plan
}

// ComputeRestorePlan compares the current window list against preSnapshot and
// returns moves for every still-existing window whose bounds drifted while the
// virtual display was active.
func ComputeRestorePlan(preSnapshot, current []WindowBounds) map[int32]map[uint32]Rect {
	if len(preSnapshot) == 0 {
		return nil
	}
	origByID := make(map[uint32]Rect, len(preSnapshot))
	for _, w := range preSnapshot {
		origByID[w.ID] = w.Bounds
	}
	plan := map[int32]map[uint32]Rect{}
	for _, w := range current {
		orig, ok := origByID[w.ID]
		if !ok || orig == w.Bounds {
			continue
		}
		if plan[w.PID] == nil {
			plan[w.PID] = map[uint32]Rect{}
		}
		plan[w.PID][w.ID] = orig
	}
	if len(plan) == 0 {
		return nil
	}
	return plan
}

const (
	menuBarHeight     = 25.0
	realWindowMinW    = 320.0
	realWindowMinH    = 240.0
	fillMatchSlack    = 8.0
	keepPlacedInitGap = 3 * time.Second
	keepPlacedMaxGap  = 60 * time.Second
	keepPlacedSteady  = 5
)

// FillRect returns the full usable area of display underneath its 25pt menu bar.
func FillRect(display Rect) Rect {
	if display.W <= 0 || display.H <= menuBarHeight {
		return display
	}
	return Rect{
		X: display.X,
		Y: display.Y + menuBarHeight,
		W: display.W,
		H: display.H - menuBarHeight,
	}
}

// IsRealWindow filters out tiny helper/palette slivers that should not be
// promoted onto or treated as filling the phone display.
func IsRealWindow(w WindowBounds) bool {
	return w.Bounds.W >= realWindowMinW && w.Bounds.H >= realWindowMinH
}

// FillsRect reports whether a window rect already fills display under its menu bar.
func FillsRect(win, display Rect) bool {
	return math.Abs(win.X-display.X) <= fillMatchSlack &&
		math.Abs(win.X+win.W-(display.X+display.W)) <= fillMatchSlack &&
		win.Y <= display.Y+40 &&
		win.Y >= display.Y-fillMatchSlack &&
		math.Abs(win.Y+win.H-(display.Y+display.H)) <= fillMatchSlack
}

// SelectFrontWindowToBring chooses the foreground real-size window to bring onto
// a newly created virtual display so Fit to Phone opens on active work instead of
// blank wallpaper. Returns (_, _, false) if a real window already fills vdRect
// or no controllable real window exists.
func SelectFrontWindowToBring(wins []WindowBounds, vdID uint32, vdRect Rect) (WindowBounds, Rect, bool) {
	if vdRect.W <= 0 || vdRect.H <= menuBarHeight {
		return WindowBounds{}, Rect{}, false
	}
	real := make([]WindowBounds, 0, len(wins))
	for _, w := range wins {
		if IsRealWindow(w) {
			real = append(real, w)
		}
	}
	if len(real) == 0 {
		return WindowBounds{}, Rect{}, false
	}
	for _, w := range real {
		onVD := (vdID != 0 && w.DisplayID == vdID) || RectContainsCenter(w.Bounds, vdRect)
		if onVD {
			if FillsRect(w.Bounds, vdRect) {
				return WindowBounds{}, Rect{}, false
			}
			return w, FillRect(vdRect), true
		}
	}
	for _, w := range real {
		if w.Focused {
			return w, FillRect(vdRect), true
		}
	}
	return real[0], FillRect(vdRect), true
}

// ComputeMoveOntoRect computes the target bounds to move window w onto an active
// virtual display when focused. Returns (Rect{}, false) if w is already on vdRect.
func ComputeMoveOntoRect(w WindowBounds, vdID uint32, vdRect Rect) (Rect, bool) {
	if vdRect.W <= 0 || vdRect.H <= menuBarHeight {
		return Rect{}, false
	}
	if (vdID != 0 && w.DisplayID == vdID) || RectContainsCenter(w.Bounds, vdRect) {
		return Rect{}, false
	}
	if IsRealWindow(w) {
		return FillRect(vdRect), true
	}
	f := w.Bounds
	f.W = min(f.W, vdRect.W)
	f.H = min(f.H, vdRect.H-menuBarHeight)
	f.X = vdRect.X + (vdRect.W-f.W)/2
	f.Y = vdRect.Y + menuBarHeight + (vdRect.H-menuBarHeight-f.H)/2
	return f, true
}

// KeepPlacedLoop runs bounded placement verification with exponential backoff
// (3s -> 6s -> 12s -> 24s -> 48s, stopping after maxSteady consecutive clean
// checks) so steady-state virtual displays stop forking probe subprocesses.
func KeepPlacedLoop(
	ctx context.Context,
	initInterval, maxInterval time.Duration,
	maxFixes, maxSteady int,
	wait func(context.Context, time.Duration) bool,
	checkAndFix func() (fixed bool, ok bool),
) {
	if initInterval <= 0 {
		initInterval = keepPlacedInitGap
	}
	if maxInterval < initInterval {
		maxInterval = keepPlacedMaxGap
	}
	if maxFixes <= 0 {
		maxFixes = 3
	}
	if maxSteady <= 0 {
		maxSteady = keepPlacedSteady
	}
	if wait == nil {
		wait = func(c context.Context, d time.Duration) bool {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-c.Done():
				return false
			case <-t.C:
				return true
			}
		}
	}

	interval := initInterval
	steady := 0
	for fixes := 0; fixes < maxFixes && steady < maxSteady; {
		if !wait(ctx, interval) {
			return
		}
		fixed, ok := checkAndFix()
		if !ok {
			steady++
			interval = min(interval*2, maxInterval)
			continue
		}
		if fixed {
			fixes++
			steady = 0
			interval = initInterval
			continue
		}
		steady++
		interval = min(interval*2, maxInterval)
	}
}
