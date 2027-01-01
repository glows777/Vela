//go:build darwin

package vdisplay

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

type cgSize struct{ W, H float64 }
type cgPoint struct{ X, Y float64 }

const (
	defaultSettleHold = 2 * time.Second
	maxPlaceFixes     = 3
	modeReaskInterval = 1 * time.Second
)

var cg struct {
	once sync.Once
	err  error

	activeList  func(max uint32, ids *uint32, count *uint32) int32
	onlineList  func(max uint32, ids *uint32, count *uint32) int32
	mainID      func() uint32
	vendor      func(id uint32) uint32
	bounds      func(id uint32) Rect
	curMode     func(id uint32) uintptr
	allModes    func(id uint32, opts uintptr) uintptr
	modeW       func(m uintptr) uintptr
	modeH       func(m uintptr) uintptr
	modePW      func(m uintptr) uintptr
	modePH      func(m uintptr) uintptr
	setMode     func(id uint32, m uintptr, opts uintptr) int32
	beginCfg    func(cfg *uintptr) int32
	cfgOrigin   func(cfg uintptr, id uint32, x, y int32) int32
	cfgMode     func(cfg uintptr, id uint32, m uintptr, opts uintptr) int32
	completeCfg func(cfg uintptr, opt uint32) int32
	cancelCfg   func(cfg uintptr) int32
	windowList  func(opt uint32, rel uint32) uintptr

	assertCreate func(kind uintptr, level uint32, name uintptr, id *uint32) int32
	declareAct   func(name uintptr, userType uint32, id *uint32) int32
	assertDrop   func(id uint32) int32

	cfString  func(alloc uintptr, s string, enc uint32) uintptr
	cfRelease func(p uintptr)
	arrCount  func(a uintptr) int
	arrAt     func(a uintptr, i int) uintptr

	axTrusted  func() bool
	axApp      func(pid int32) uintptr
	axCopy     func(el, attr uintptr, out *uintptr) int32
	axSet      func(el, attr, val uintptr) int32
	axValueNew func(kind uint32, p unsafe.Pointer) uintptr
	axWindowID func(el uintptr, id *uint32) int32

	queue    uintptr
	dupModes uintptr
	cfTrue   uintptr
}

func loadCG() error {
	cg.once.Do(func() {
		open := func(path string) uintptr {
			if cg.err != nil {
				return 0
			}
			h, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_GLOBAL)
			if err != nil {
				cg.err = fmt.Errorf("dlopen %s: %w", path, err)
			}
			return h
		}
		fw := func(name string) string { return "/System/Library/Frameworks/" + name + ".framework/" + name }
		cgLib := open(fw("CoreGraphics"))
		cfLib := open(fw("CoreFoundation"))
		ioLib := open(fw("IOKit"))
		asLib := open(fw("ApplicationServices"))
		sysLib := open("/usr/lib/libSystem.B.dylib")
		if cg.err != nil {
			return
		}
		reg := func(fptr any, lib uintptr, name string) {
			p, err := purego.Dlsym(lib, name)
			if err != nil {
				if cg.err == nil {
					cg.err = fmt.Errorf("dlsym %s: %w", name, err)
				}
				return
			}
			purego.RegisterFunc(fptr, p)
		}
		reg(&cg.activeList, cgLib, "CGGetActiveDisplayList")
		reg(&cg.onlineList, cgLib, "CGGetOnlineDisplayList")
		reg(&cg.mainID, cgLib, "CGMainDisplayID")
		reg(&cg.vendor, cgLib, "CGDisplayVendorNumber")
		reg(&cg.bounds, cgLib, "CGDisplayBounds")
		reg(&cg.curMode, cgLib, "CGDisplayCopyDisplayMode")
		reg(&cg.allModes, cgLib, "CGDisplayCopyAllDisplayModes")
		reg(&cg.modeW, cgLib, "CGDisplayModeGetWidth")
		reg(&cg.modeH, cgLib, "CGDisplayModeGetHeight")
		reg(&cg.modePW, cgLib, "CGDisplayModeGetPixelWidth")
		reg(&cg.modePH, cgLib, "CGDisplayModeGetPixelHeight")
		reg(&cg.setMode, cgLib, "CGDisplaySetDisplayMode")
		reg(&cg.beginCfg, cgLib, "CGBeginDisplayConfiguration")
		reg(&cg.cfgOrigin, cgLib, "CGConfigureDisplayOrigin")
		reg(&cg.cfgMode, cgLib, "CGConfigureDisplayWithDisplayMode")
		reg(&cg.completeCfg, cgLib, "CGCompleteDisplayConfiguration")
		reg(&cg.cancelCfg, cgLib, "CGCancelDisplayConfiguration")
		reg(&cg.windowList, cgLib, "CGWindowListCopyWindowInfo")
		reg(&cg.assertCreate, ioLib, "IOPMAssertionCreateWithName")
		reg(&cg.declareAct, ioLib, "IOPMAssertionDeclareUserActivity")
		reg(&cg.assertDrop, ioLib, "IOPMAssertionRelease")
		reg(&cg.cfString, cfLib, "CFStringCreateWithCString")
		reg(&cg.cfRelease, cfLib, "CFRelease")
		reg(&cg.arrCount, cfLib, "CFArrayGetCount")
		reg(&cg.arrAt, cfLib, "CFArrayGetValueAtIndex")
		reg(&cg.axTrusted, asLib, "AXIsProcessTrusted")
		reg(&cg.axApp, asLib, "AXUIElementCreateApplication")
		reg(&cg.axCopy, asLib, "AXUIElementCopyAttributeValue")
		reg(&cg.axSet, asLib, "AXUIElementSetAttributeValue")
		reg(&cg.axValueNew, asLib, "AXValueCreate")
		reg(&cg.axWindowID, asLib, "_AXUIElementGetWindow")
		var qCreate func(label string, attr uintptr) uintptr
		reg(&qCreate, sysLib, "dispatch_queue_create")
		if cg.err != nil {
			return
		}
		// Satisfy macOS 26.5 CGS_REQUIRE_INIT before any virtual display calls.
		_ = cg.mainID()
		for _, c := range []string{"CGVirtualDisplay", "CGVirtualDisplayDescriptor", "CGVirtualDisplaySettings", "CGVirtualDisplayMode"} {
			if objc.GetClass(c) == 0 {
				cg.err = fmt.Errorf("missing CoreGraphics ObjC class %s", c)
				return
			}
		}
		global := func(lib uintptr, name string) uintptr {
			p, err := purego.Dlsym(lib, name)
			if err != nil || p == 0 {
				return 0
			}
			return **(**uintptr)(unsafe.Pointer(&p))
		}
		cg.dupModes = global(cgLib, "kCGDisplayShowDuplicateLowResolutionModes")
		cg.cfTrue = global(cfLib, "kCFBooleanTrue")
		if cg.dupModes == 0 || cg.cfTrue == 0 {
			cg.err = errors.New("CoreGraphics missing kCGDisplayShowDuplicateLowResolutionModes")
			return
		}
		cg.queue = qCreate("dev.vela.screen-host.vdisplay\x00", 0)
	})
	return cg.err
}

// Available reports whether CGVirtualDisplay is supported on this macOS host.
func Available() bool { return loadCG() == nil }

func pool(fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	p := objc.ID(objc.GetClass("NSAutoreleasePool")).Send(objc.RegisterName("new"))
	defer p.Send(objc.RegisterName("drain"))
	fn()
}

func nsString(s string) objc.ID {
	b := append([]byte(s), 0)
	id := objc.ID(objc.GetClass("NSString")).Send(objc.RegisterName("stringWithUTF8String:"), unsafe.Pointer(&b[0]))
	runtime.KeepAlive(b)
	return id
}

func responds(id objc.ID, sel string) bool {
	return objc.Send[bool](id, objc.RegisterName("respondsToSelector:"), objc.RegisterName(sel))
}

func listOnlineIDs() []uint32 {
	var ids [32]uint32
	var n uint32
	if cg.onlineList(uint32(len(ids)), &ids[0], &n) != 0 {
		return nil
	}
	return append([]uint32(nil), ids[:n]...)
}

func currentSnapshot() ProbeSnapshot {
	mainID := cg.mainID()
	ids := listOnlineIDs()
	snap := ProbeSnapshot{
		MainID:   mainID,
		Displays: make([]DisplayRect, 0, len(ids)),
	}
	for _, id := range ids {
		snap.Displays = append(snap.Displays, DisplayRect{
			ID:      id,
			Vendor:  cg.vendor(id),
			Primary: id == mainID,
			Rect:    cg.bounds(id),
		})
	}
	return snap
}

// ProbeLiveBounds queries live WindowServer bounds for displayID via a fresh
// `--virtual-display-probe` subprocess so non-AppKit host processes never rely
// on stale cached CoreGraphics arrangements (e.g. after slot rotation).
func ProbeLiveBounds(ctx context.Context, displayID uint32) (Rect, bool) {
	if displayID == 0 || loadCG() != nil {
		return Rect{}, false
	}
	if exePath, err := os.Executable(); err == nil && exePath != "" {
		if snap, ok := freshProbe(ctx, exePath); ok {
			if disp, found := snap.FindDisplay(displayID); found {
				return disp.Rect, true
			}
			return Rect{}, false
		}
	}
	for _, id := range listOnlineIDs() {
		if id == displayID {
			return cg.bounds(displayID), true
		}
	}
	return Rect{}, false
}

// DisplayOnline reports whether displayID is currently online in WindowServer,
// preferring a fresh `--virtual-display-probe` subprocess over the cached
// in-process CoreGraphics display list.
func DisplayOnline(displayID uint32) bool {
	if displayID == 0 || loadCG() != nil {
		return false
	}
	if exePath, err := os.Executable(); err == nil && exePath != "" {
		if snap, ok := freshProbe(context.Background(), exePath); ok {
			_, found := snap.FindDisplay(displayID)
			return found
		}
	}
	for _, id := range listOnlineIDs() {
		if id == displayID {
			return true
		}
	}
	return false
}

// DeclareWake wakes sleeping displays via IOPMAssertionDeclareUserActivity so
// WindowServer never defers virtual display removal until a future wake.
func DeclareWake() {
	if loadCG() != nil {
		return
	}
	name := cg.cfString(0, "Vela VirtualDisplay teardown", 0x08000100)
	if name == 0 {
		return
	}
	defer cg.cfRelease(name)
	var id uint32
	if cg.declareAct(name, 0, &id) == 0 {
		time.AfterFunc(3*time.Second, func() { cg.assertDrop(id) })
	}
}

func holdAwake() func() {
	kind := cg.cfString(0, "PreventUserIdleDisplaySleep", 0x08000100)
	name := cg.cfString(0, "Vela VirtualDisplay active", 0x08000100)
	defer cg.cfRelease(kind)
	defer cg.cfRelease(name)
	var id uint32
	if cg.assertCreate(kind, 255, name, &id) != 0 {
		return func() {}
	}
	return func() { cg.assertDrop(id) }
}

// RunProbeMain implements `--virtual-display-probe`, writing live WindowServer
// display geometry as one JSON line so the helper sees real arrangement updates.
func RunProbeMain(out io.Writer) int {
	if loadCG() != nil {
		return 1
	}
	if json.NewEncoder(out).Encode(currentSnapshot()) != nil {
		return 1
	}
	return 0
}

func freshProbe(ctx context.Context, exePath string) (ProbeSnapshot, bool) {
	if exePath == "" || ctx.Err() != nil {
		return ProbeSnapshot{}, false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, exePath, ProbeArg)
	out, err := cmd.Output()
	if err != nil {
		return ProbeSnapshot{}, false
	}
	var snap ProbeSnapshot
	if err := json.Unmarshal(out, &snap); err != nil || len(snap.Displays) == 0 {
		return ProbeSnapshot{}, false
	}
	return snap, true
}

// SnapshotWindows enumerates on-screen layer-0 windows via CoreGraphics.
func SnapshotWindows() []WindowBounds {
	if loadCG() != nil {
		return nil
	}
	var out []WindowBounds
	pool(func() {
		const onScreenOnly, excludeDesktop = 1 << 0, 1 << 4
		arr := cg.windowList(onScreenOnly|excludeDesktop, 0)
		if arr == 0 {
			return
		}
		defer cg.cfRelease(arr)
		sel := objc.RegisterName
		num := func(dict objc.ID, key string) float64 {
			v := dict.Send(sel("objectForKey:"), nsString(key))
			if v == 0 {
				return math.NaN()
			}
			return objc.Send[float64](v, sel("doubleValue"))
		}
		for i := 0; i < cg.arrCount(arr); i++ {
			w := objc.ID(cg.arrAt(arr, i))
			if num(w, "kCGWindowLayer") != 0 {
				continue
			}
			b := w.Send(sel("objectForKey:"), nsString("kCGWindowBounds"))
			if b == 0 {
				continue
			}
			rect := Rect{
				X: num(b, "X"),
				Y: num(b, "Y"),
				W: num(b, "Width"),
				H: num(b, "Height"),
			}
			if math.IsNaN(rect.X) || math.IsNaN(rect.Y) || rect.W < 120 || rect.H < 80 {
				continue
			}
			out = append(out, WindowBounds{
				ID:     uint32(num(w, "kCGWindowNumber")),
				PID:    int32(num(w, "kCGWindowOwnerPID")),
				Bounds: rect,
			})
		}
	})
	return out
}

// MoveWindows applies AXSize -> AXPosition -> AXSize moves via Accessibility
// (fallback when vela-screen-control is not configured).
func MoveWindows(plan map[int32]map[uint32]Rect) {
	if len(plan) == 0 || loadCG() != nil || !cg.axTrusted() {
		return
	}
	selfPID := int32(os.Getpid())
	attr := func(s string) uintptr { return cg.cfString(0, s, 0x08000100) }
	aWindows, aPos, aSize := attr("AXWindows"), attr("AXPosition"), attr("AXSize")
	defer cg.cfRelease(aWindows)
	defer cg.cfRelease(aPos)
	defer cg.cfRelease(aSize)
	const kPoint, kSize = 1, 2

	for pid, frames := range plan {
		if pid <= 0 || pid == selfPID || len(frames) == 0 {
			continue
		}
		app := cg.axApp(pid)
		if app == 0 {
			continue
		}
		var wins uintptr
		if cg.axCopy(app, aWindows, &wins) == 0 && wins != 0 {
			for i := 0; i < cg.arrCount(wins); i++ {
				el := cg.arrAt(wins, i)
				var wid uint32
				if cg.axWindowID(el, &wid) != 0 {
					continue
				}
				f, ok := frames[wid]
				if !ok {
					continue
				}
				sz := cgSize{f.W, f.H}
				pt := cgPoint{f.X, f.Y}
				for _, step := range []struct {
					a    uintptr
					kind uint32
					p    unsafe.Pointer
				}{
					{aSize, kSize, unsafe.Pointer(&sz)},
					{aPos, kPoint, unsafe.Pointer(&pt)},
					{aSize, kSize, unsafe.Pointer(&sz)},
				} {
					if v := cg.axValueNew(step.kind, step.p); v != 0 {
						cg.axSet(el, step.a, v)
						cg.cfRelease(v)
					}
				}
			}
			cg.cfRelease(wins)
		}
		cg.cfRelease(app)
	}
}

type helperDisplay struct {
	obj       objc.ID
	id        uint32
	w, h      int
	scale     float64
	slot      int
	ownMain   uint32
	alone     bool
	wantX     int
	wantY     int
	exePath   string
	mu        sync.Mutex
}

func (d *helperDisplay) ours() bool {
	return d.obj != 0 && d.id != 0 && cg.vendor(d.id) == VendorID
}

func (d *helperDisplay) wantPixelWidth() int {
	return int(math.Round(float64(d.w) * d.scale))
}

func (d *helperDisplay) modeMatches() bool {
	m := cg.curMode(d.id)
	if m == 0 {
		return false
	}
	defer cg.cfRelease(m)
	return int(cg.modeW(m)) == d.w && int(cg.modeH(m)) == d.h && int(cg.modePW(m)) == d.wantPixelWidth()
}

func (d *helperDisplay) withDesiredMode(fn func(mode uintptr)) bool {
	if !d.ours() {
		return false
	}
	wantPW := d.wantPixelWidth()
	found := false
	pool(func() {
		sel := objc.RegisterName
		opts := objc.ID(objc.GetClass("NSDictionary")).Send(sel("dictionaryWithObject:forKey:"), cg.cfTrue, cg.dupModes)
		arr := cg.allModes(d.id, uintptr(opts))
		if arr == 0 {
			return
		}
		defer cg.cfRelease(arr)
		for i := 0; i < cg.arrCount(arr); i++ {
			m := cg.arrAt(arr, i)
			if int(cg.modeW(m)) == d.w && int(cg.modeH(m)) == d.h && int(cg.modePW(m)) == wantPW {
				fn(m)
				found = true
				return
			}
		}
	})
	return found
}

// placeOnlyOurs configures ONLY our own virtual display (verified by VendorID)
// using kCGConfigureForAppOnly, never modifying any physical or third-party display.
func (d *helperDisplay) placeOnlyOurs(snap ProbeSnapshot) {
	if !d.ours() {
		return
	}
	var mainRect Rect
	var others []Rect
	for _, disp := range snap.Displays {
		if disp.ID == d.id {
			continue
		}
		if disp.ID == d.ownMain {
			mainRect = disp.Rect
		} else {
			others = append(others, disp.Rect)
		}
	}
	if mainRect.W <= 0 || mainRect.H <= 0 {
		mainRect = cg.bounds(d.ownMain)
	}
	x, y := PlaceOrigin(mainRect, others, d.w, d.h, d.slot)
	d.wantX, d.wantY = x, y

	var cfg uintptr
	if cg.beginCfg(&cfg) != 0 {
		return
	}
	d.withDesiredMode(func(m uintptr) { cg.cfgMode(cfg, d.id, m, 0) })
	if !d.alone && cg.cfgOrigin(cfg, d.id, int32(x), int32(y)) != 0 {
		cg.cancelCfg(cfg)
		return
	}
	const kCGConfigureForAppOnly = 0
	cg.completeCfg(cfg, kCGConfigureForAppOnly)
}

func (d *helperDisplay) placedIn(snap ProbeSnapshot) bool {
	if d.alone {
		return true
	}
	own, hasOwn := snap.FindDisplay(d.ownMain)
	me, hasMe := snap.FindDisplay(d.id)
	if !hasOwn || !hasMe {
		return true
	}
	return snap.MainID == d.ownMain &&
		int(math.Round(own.Rect.X)) == 0 && int(math.Round(own.Rect.Y)) == 0 &&
		int(math.Round(me.Rect.X)) == d.wantX && int(math.Round(me.Rect.Y)) == d.wantY
}

func (d *helperDisplay) settle(ctx context.Context, hold time.Duration) error {
	if d.alone {
		return nil
	}
	if hold <= 0 {
		hold = defaultSettleHold
	}
	fixes := 0
	since := time.Now()
	deadline := time.Now().Add(max(hold+6*time.Second, 8*time.Second))
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		snap, ok := freshProbe(ctx, d.exePath)
		if !ok {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return nil
		}
		if d.placedIn(snap) {
			if time.Since(since) >= hold {
				return nil
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(200 * time.Millisecond):
			}
			continue
		}
		fixes++
		if fixes > maxPlaceFixes {
			return ErrMainDisplayStolen
		}
		d.placeOnlyOurs(snap)
		since = time.Now()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
	return ErrMainDisplayStolen
}

func (d *helperDisplay) keepPlaced(ctx context.Context) {
	if d.alone {
		return
	}
	KeepPlacedLoop(ctx, 3*time.Second, 60*time.Second, maxPlaceFixes, 5, nil, func() (fixed bool, ok bool) {
		snap, probed := freshProbe(ctx, d.exePath)
		if !probed {
			return false, false
		}
		if d.placedIn(snap) {
			return false, true
		}
		d.mu.Lock()
		if ctx.Err() == nil {
			d.placeOnlyOurs(snap)
		}
		d.mu.Unlock()
		return true, true
	})
}

func (d *helperDisplay) info() Info {
	b := cg.bounds(d.id)
	if snap, ok := freshProbe(context.Background(), d.exePath); ok {
		if disp, found := snap.FindDisplay(d.id); found && disp.Rect.W > 0 && disp.Rect.H > 0 {
			b = disp.Rect
		}
	}
	pw, ph := d.wantPixelWidth(), int(math.Round(float64(d.h)*d.scale))
	if m := cg.curMode(d.id); m != 0 {
		pw = int(cg.modePW(m))
		ph = int(cg.modePH(m))
		cg.cfRelease(m)
	}
	return Info{
		DisplayID:   d.id,
		Slot:        d.slot,
		Serial:      SlotSerial(d.slot),
		Name:        SlotName(d.slot),
		X:           b.X,
		Y:           b.Y,
		Width:       b.W,
		Height:      b.H,
		PixelWidth:  pw,
		PixelHeight: ph,
		Scale:       d.scale,
		Alone:       d.alone,
	}
}

func (d *helperDisplay) release() {
	DeclareWake()
	d.mu.Lock()
	obj := d.obj
	d.obj = 0
	d.mu.Unlock()
	if obj != 0 {
		pool(func() { obj.Send(objc.RegisterName("release")) })
	}
}

// RunHelperMain runs the dedicated short-lived `--virtual-display-helper` subprocess.
// It holds a single CGVirtualDisplay and exits immediately on stdin EOF, SIGTERM,
// or SIGINT so macOS WindowServer removes the virtual display within <= 1.5s.
func RunHelperMain(args []string, in io.Reader, out io.Writer) int {
	enc := json.NewEncoder(out)
	fail := func(err error) int {
		_ = enc.Encode(Info{Error: err.Error()})
		return 1
	}

	fs := flag.NewFlagSet("virtual-display-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	pw := fs.Float64("w", DefaultPhoneWidth, "Phone logical width")
	ph := fs.Float64("h", DefaultPhoneHeight, "Phone logical height")
	scaleFlag := fs.Float64("scale", DefaultScale, "HiDPI scale (1 or 2)")
	slotFlag := fs.Int("slot", 0, "Fixed serial slot (0 or 1)")
	settleMs := fs.Int("settle-ms", int(defaultSettleHold.Milliseconds()), "Main-display steal settle hold in ms")
	if err := fs.Parse(args); err != nil {
		return fail(err)
	}
	if *slotFlag < 0 || *slotFlag >= Slots {
		return fail(fmt.Errorf("invalid slot %d (expected 0..%d)", *slotFlag, Slots-1))
	}

	// Monitor parent stdin EOF and SIGTERM/SIGINT BEFORE creating CGVirtualDisplay
	// so parent death during startup tears down immediately without orphaning a display.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(sigCh)
	go func() {
		select {
		case <-sigCh:
			cancel()
		case <-ctx.Done():
		}
	}()

	lineCh := make(chan []byte, 8)
	go func() {
		defer close(lineCh)
		defer cancel()
		sc := bufio.NewScanner(in)
		for sc.Scan() {
			cp := append([]byte(nil), sc.Bytes()...)
			select {
			case lineCh <- cp:
			case <-ctx.Done():
				return
			}
		}
	}()

	if ctx.Err() != nil {
		return 0
	}
	if err := loadCG(); err != nil {
		return fail(err)
	}
	if ctx.Err() != nil {
		return 0
	}

	w, h, scale := ComputeSize(*pw, *ph, *scaleFlag)
	exePath, _ := os.Executable()
	initSnap := currentSnapshot()
	alone := IsHeadless(initSnap.Displays)
	ownMainDisp, hasOwnMain := OwnMainDisplay(initSnap.MainID, initSnap.Displays)
	var ownMainID uint32
	if hasOwnMain {
		ownMainID = ownMainDisp.ID
	}

	releaseAwake := holdAwake()
	defer releaseAwake()

	d := &helperDisplay{
		w:       w,
		h:       h,
		scale:   scale,
		slot:    *slotFlag,
		ownMain: ownMainID,
		alone:   alone,
		exePath: exePath,
	}

	var createErr error
	pool(func() {
		sel := objc.RegisterName
		desc := objc.ID(objc.GetClass("CGVirtualDisplayDescriptor")).Send(sel("alloc")).Send(sel("init"))
		if desc == 0 {
			createErr = errors.New("CGVirtualDisplayDescriptor alloc failed")
			return
		}
		defer desc.Send(sel("release"))
		if responds(desc, "setDispatchQueue:") {
			desc.Send(sel("setDispatchQueue:"), cg.queue)
		} else {
			desc.Send(sel("setQueue:"), cg.queue)
		}
		desc.Send(sel("setName:"), nsString(SlotName(d.slot)))
		desc.Send(sel("setMaxPixelsWide:"), uint32(MaxPixels))
		desc.Send(sel("setMaxPixelsHigh:"), uint32(MaxPixels))
		mm := func(pt int) float64 { return math.Round(float64(pt) / 150 * 25.4) }
		desc.Send(sel("setSizeInMillimeters:"), cgSize{mm(MaxPixels / 2), mm(MaxPixels / 2)})
		desc.Send(sel("setVendorID:"), VendorID)
		desc.Send(sel("setProductID:"), ProductID)
		desc.Send(sel("setSerialNum:"), SlotSerial(d.slot))
		d.obj = objc.ID(objc.GetClass("CGVirtualDisplay")).Send(sel("alloc")).Send(sel("initWithDescriptor:"), desc)
		if d.obj == 0 {
			createErr = errors.New("CGVirtualDisplay initWithDescriptor returned nil")
			return
		}
		d.id = objc.Send[uint32](d.obj, sel("displayID"))
	})
	if createErr != nil {
		return fail(createErr)
	}
	defer d.release()
	var keepWG sync.WaitGroup
	defer func() {
		cancel()
		keepWG.Wait()
	}()
	if ctx.Err() != nil {
		return 0
	}

	applyModes := func(list [][2]int) bool {
		var ok bool
		pool(func() {
			sel := objc.RegisterName
			settings := objc.ID(objc.GetClass("CGVirtualDisplaySettings")).Send(sel("alloc")).Send(sel("init"))
			defer settings.Send(sel("release"))
			hiDPI := uint32(0)
			if scale >= 2 {
				hiDPI = 1
			}
			settings.Send(sel("setHiDPI:"), hiDPI)
			arr := objc.ID(objc.GetClass("NSMutableArray")).Send(sel("arrayWithCapacity:"), uintptr(len(list)))
			for _, m := range list {
				mode := objc.ID(objc.GetClass("CGVirtualDisplayMode")).Send(sel("alloc")).Send(sel("initWithWidth:height:refreshRate:"), uint32(m[0]), uint32(m[1]), float64(60))
				if mode != 0 {
					arr.Send(sel("addObject:"), mode)
					mode.Send(sel("release"))
				}
			}
			settings.Send(sel("setModes:"), arr)
			ok = objc.Send[bool](d.obj, sel("applySettings:"), settings)
		})
		return ok
	}

	modes := Modes(w, h, scale)
	if !applyModes(modes) && (len(modes) <= 1 || !applyModes([][2]int{{w, h}})) {
		return fail(fmt.Errorf("CGVirtualDisplay applySettings %dx%d failed", w, h))
	}

	// Wait for the desired HiDPI mode to become active (asking at most once per second).
	var lastAsk time.Time
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); {
		if ctx.Err() != nil {
			return 0
		}
		b := cg.bounds(d.id)
		if int(math.Round(b.W)) == w && int(math.Round(b.H)) == h && d.modeMatches() {
			break
		}
		if lastAsk.IsZero() || time.Since(lastAsk) >= modeReaskInterval {
			if d.withDesiredMode(func(m uintptr) { cg.setMode(d.id, m, 0) }) {
				lastAsk = time.Now()
			}
		}
		select {
		case <-ctx.Done():
			return 0
		case <-time.After(35 * time.Millisecond):
		}
	}
	if ctx.Err() != nil {
		return 0
	}

	if snap, ok := freshProbe(ctx, exePath); ok {
		d.placeOnlyOurs(snap)
	} else if ctx.Err() != nil {
		return 0
	} else {
		d.placeOnlyOurs(currentSnapshot())
	}

	// 2s main-display steal stability verification (gives up cleanly if macOS steals Main > 3x
	// or exits immediately if parent dies during settle).
	if err := d.settle(ctx, time.Duration(*settleMs)*time.Millisecond); err != nil {
		if ctx.Err() != nil {
			return 0
		}
		return fail(err)
	}
	if ctx.Err() != nil {
		return 0
	}

	if err := enc.Encode(d.info()); err != nil {
		return 1
	}

	keepWG.Add(1)
	go func() {
		defer keepWG.Done()
		d.keepPlaced(ctx)
	}()

	for {
		select {
		case <-ctx.Done():
			return 0
		case raw, ok := <-lineCh:
			if !ok {
				return 0
			}
			var req struct {
				W     float64 `json:"w"`
				H     float64 `json:"h"`
				Scale float64 `json:"scale"`
			}
			if json.Unmarshal(raw, &req) != nil {
				continue
			}
			nw, nh, ns := ComputeSize(req.W, req.H, req.Scale)
			d.mu.Lock()
			same := nw == d.w && nh == d.h && ns == d.scale
			info := d.info()
			d.mu.Unlock()
			if same {
				_ = enc.Encode(info)
			} else {
				_ = enc.Encode(Info{Error: ErrShapeChanged.Error()})
			}
		}
	}
}
