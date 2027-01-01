//go:build darwin

package privacy

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

const (
	panelLevelScreenSaver = 1000 // NSScreenSaverWindowLevel
	fadeInDuration        = 160 * time.Millisecond
	fadeStepInterval      = 12 * time.Millisecond
	watchdogTick          = 100 * time.Millisecond

	evKeyDown         = 10
	evKeyUp           = 11
	evTapOffTimeout   = 0xFFFFFFFE
	evTapOffUserInput = 0xFFFFFFFF
	fieldKeycode      = 9
	fieldAutorepeat   = 8
	fieldUserData     = 42

	lineGrey byte = 0x5C
	hintGrey byte = 0x3A
)

type nsRect struct{ X, Y, W, H float64 }

var privNative struct {
	once sync.Once
	err  error

	cgMainDisplay func() uint32
	cgVendor      func(id uint32) uint32
	tapCreate     func(tap, place, options uint32, mask uint64, cb, info uintptr) uintptr
	tapEnable     func(tap uintptr, on bool)
	eventField    func(ev uintptr, field uint32) int64
	keyState      func(state int32, key uint16) bool
	listenOK      func() bool // CGPreflightListenEventAccess (may be nil)
	secInput      func() bool // IsSecureEventInputEnabled (may be nil)
	axTrusted     func() bool
	sessionDict   func() uintptr
	portSource    func(alloc, port uintptr, order int) uintptr
	mainLoop      func() uintptr
	addSource     func(loop, src, mode uintptr)
	removeSource  func(loop, src, mode uintptr)
	portInval     func(port uintptr)
	cfRelease     func(p uintptr)
	cfDictGet     func(d, k uintptr) uintptr
	cfBool        func(b uintptr) bool
	cfStr         func(alloc uintptr, s string, enc uint32) uintptr

	commonModes uintptr
	kLockedKey  uintptr
	tapCB       uintptr

	sel     func(string) objc.SEL
	sAlloc  objc.SEL
	sRel    objc.SEL
	nsColor objc.ID
}

var (
	activeTapPort atomic.Uintptr
	activeEscFSM  atomic.Pointer[EscHoldFSM]
)

func loadAppKit() error {
	n := &privNative
	n.once.Do(func() {
		open := func(path string) uintptr {
			if n.err != nil {
				return 0
			}
			h, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_GLOBAL)
			if err != nil {
				n.err = fmt.Errorf("dlopen %s: %w", path, err)
			}
			return h
		}
		fw := func(name string) string { return "/System/Library/Frameworks/" + name + ".framework/" + name }
		cg := open(fw("CoreGraphics"))
		cf := open(fw("CoreFoundation"))
		as := open(fw("ApplicationServices"))
		open(fw("AppKit"))
		if n.err != nil {
			return
		}
		reg := func(fptr any, lib uintptr, name string) {
			p, err := purego.Dlsym(lib, name)
			if err != nil {
				if n.err == nil {
					n.err = fmt.Errorf("dlsym %s: %w", name, err)
				}
				return
			}
			purego.RegisterFunc(fptr, p)
		}
		reg(&n.cgMainDisplay, cg, "CGMainDisplayID")
		reg(&n.cgVendor, cg, "CGDisplayVendorNumber")
		reg(&n.tapCreate, cg, "CGEventTapCreate")
		reg(&n.tapEnable, cg, "CGEventTapEnable")
		reg(&n.eventField, cg, "CGEventGetIntegerValueField")
		reg(&n.keyState, cg, "CGEventSourceKeyState")
		reg(&n.sessionDict, cg, "CGSessionCopyCurrentDictionary")
		reg(&n.axTrusted, as, "AXIsProcessTrusted")
		reg(&n.portSource, cf, "CFMachPortCreateRunLoopSource")
		reg(&n.mainLoop, cf, "CFRunLoopGetMain")
		reg(&n.addSource, cf, "CFRunLoopAddSource")
		reg(&n.removeSource, cf, "CFRunLoopRemoveSource")
		reg(&n.portInval, cf, "CFMachPortInvalidate")
		reg(&n.cfRelease, cf, "CFRelease")
		reg(&n.cfDictGet, cf, "CFDictionaryGetValue")
		reg(&n.cfBool, cf, "CFBooleanGetValue")
		reg(&n.cfStr, cf, "CFStringCreateWithCString")
		if n.err != nil {
			return
		}
		// Satisfy macOS 26.5 CGS_REQUIRE_INIT before any WindowServer/AppKit calls.
		_ = n.cgMainDisplay()

		if p, err := purego.Dlsym(cg, "CGPreflightListenEventAccess"); err == nil && p != 0 {
			purego.RegisterFunc(&n.listenOK, p)
		}
		if hi, err := purego.Dlopen("/System/Library/Frameworks/Carbon.framework/Versions/A/Frameworks/HIToolbox.framework/HIToolbox", purego.RTLD_NOW|purego.RTLD_GLOBAL); err == nil && hi != 0 {
			if p, err := purego.Dlsym(hi, "IsSecureEventInputEnabled"); err == nil && p != 0 {
				purego.RegisterFunc(&n.secInput, p)
			}
		}
		p, err := purego.Dlsym(cf, "kCFRunLoopCommonModes")
		if err != nil || p == 0 {
			n.err = errors.New("CoreFoundation missing kCFRunLoopCommonModes")
			return
		}
		n.commonModes = **(**uintptr)(unsafe.Pointer(&p))
		n.kLockedKey = n.cfStr(0, "CGSSessionScreenIsLocked", 0x08000100)
		n.tapCB = purego.NewCallback(tapEventCallback)
		n.sel = objc.RegisterName
		n.sAlloc = n.sel("alloc")
		n.sRel = n.sel("release")
		n.nsColor = objc.ID(objc.GetClass("NSColor"))
		if objc.GetClass("NSPanel") == 0 {
			n.err = errors.New("AppKit NSPanel class unavailable")
		}
	})
	return n.err
}

// Available reports whether macOS privacy curtain panels can be created on this host.
func Available() bool { return loadAppKit() == nil }

// IsScreenLocked checks CGSessionCopyCurrentDictionary's CGSSessionScreenIsLocked flag.
func IsScreenLocked() bool {
	if loadAppKit() != nil {
		return false
	}
	d := privNative.sessionDict()
	if d == 0 {
		return false
	}
	defer privNative.cfRelease(d)
	v := privNative.cfDictGet(d, privNative.kLockedKey)
	return v != 0 && privNative.cfBool(v)
}

func nsStr(s string) objc.ID {
	b := append([]byte(s), 0)
	id := objc.ID(objc.GetClass("NSString")).Send(privNative.sel("stringWithUTF8String:"), unsafe.Pointer(&b[0]))
	runtime.KeepAlive(b)
	return id
}

func srgbColor(rgb [3]byte) objc.ID {
	return privNative.nsColor.Send(
		privNative.sel("colorWithSRGBRed:green:blue:alpha:"),
		float64(rgb[0])/255.0, float64(rgb[1])/255.0, float64(rgb[2])/255.0, 1.0,
	)
}

func greyColor(v byte) objc.ID {
	return srgbColor([3]byte{v, v, v})
}

func nsArrayIDs(a objc.ID) []objc.ID {
	if a == 0 {
		return nil
	}
	n := objc.Send[uint64](a, privNative.sel("count"))
	out := make([]objc.ID, 0, n)
	for i := uint64(0); i < n; i++ {
		out = append(out, a.Send(privNative.sel("objectAtIndex:"), i))
	}
	return out
}

func tapEventCallback(_ uintptr, typ uintptr, ev uintptr, _ uintptr) uintptr {
	n := &privNative
	switch uint32(typ) {
	case evTapOffTimeout, evTapOffUserInput:
		if port := activeTapPort.Load(); port != 0 {
			n.tapEnable(port, true)
		}
	case evKeyDown, evKeyUp:
		if ev == 0 {
			break
		}
		fsm := activeEscFSM.Load()
		if fsm == nil {
			break
		}
		keycode := n.eventField(ev, fieldKeycode)
		userData := n.eventField(ev, fieldUserData)
		isRepeat := n.eventField(ev, fieldAutorepeat) != 0
		isDown := uint32(typ) == evKeyDown
		fsm.OnKeyEvent(keycode, isDown, isRepeat, userData, time.Now())
	}
	return ev
}

type eventTap struct {
	port uintptr
	src  uintptr
}

func openListenTap() eventTap {
	n := &privNative
	ok := n.axTrusted()
	if !ok && n.listenOK != nil {
		ok = n.listenOK()
	}
	if !ok {
		return eventTap{}
	}
	const sessionTap, headInsert, listenOnly = 1, 0, 1
	mask := uint64(1)<<evKeyDown | uint64(1)<<evKeyUp
	port := n.tapCreate(sessionTap, headInsert, listenOnly, mask, n.tapCB, 0)
	if port == 0 {
		return eventTap{}
	}
	src := n.portSource(0, port, 0)
	if src == 0 {
		n.portInval(port)
		n.cfRelease(port)
		return eventTap{}
	}
	n.addSource(n.mainLoop(), src, n.commonModes)
	n.tapEnable(port, true)
	activeTapPort.Store(port)
	return eventTap{port: port, src: src}
}

func (t eventTap) close() {
	if t.port == 0 {
		return
	}
	n := &privNative
	activeTapPort.CompareAndSwap(t.port, 0)
	n.tapEnable(t.port, false)
	n.removeSource(n.mainLoop(), t.src, n.commonModes)
	n.portInval(t.port)
	n.cfRelease(t.src)
	n.cfRelease(t.port)
}

type screenEntry struct {
	displayID uint32
	frame     nsRect
	isMain    bool
}

func enumeratePhysicalScreens() []screenEntry {
	sel := privNative.sel
	mainID := privNative.cgMainDisplay()
	arr := objc.ID(objc.GetClass("NSScreen")).Send(sel("screens"))
	if arr == 0 {
		return nil
	}
	n := objc.Send[uint64](arr, sel("count"))
	key := nsStr("NSScreenNumber")
	var out []screenEntry
	for i := uint64(0); i < n; i++ {
		s := arr.Send(sel("objectAtIndex:"), i)
		num := s.Send(sel("deviceDescription")).Send(sel("objectForKey:"), key)
		var id uint32
		if num != 0 {
			id = objc.Send[uint32](num, sel("unsignedIntValue"))
		}
		if id == 0 {
			continue
		}
		// Skip Vela's own virtual displays — the privacy curtain shields physical screens.
		if privNative.cgVendor(id) == vdisplay.VendorID {
			continue
		}
		out = append(out, screenEntry{
			displayID: id,
			frame:     objc.Send[nsRect](s, sel("frame")),
			isMain:    id == mainID,
		})
	}
	return out
}

type curtainPanel struct {
	win       objc.ID
	windowID  uint32
	displayID uint32
	frame     nsRect
}

func createProbePanel(s screenEntry, drawProbe bool) (curtainPanel, error) {
	n := &privNative
	sel := n.sel
	const borderless, nonactivating, buffered = 0, 1 << 7, 2
	p := objc.ID(objc.GetClass("NSPanel")).Send(n.sAlloc).Send(
		sel("initWithContentRect:styleMask:backing:defer:"),
		s.frame, uint64(borderless|nonactivating), uint64(buffered), false,
	)
	if p == 0 {
		return curtainPanel{}, errors.New("NSPanel init failed")
	}
	p.Send(sel("setReleasedWhenClosed:"), false)
	p.Send(sel("setTitle:"), nsStr(PanelTitle))
	p.Send(sel("setLevel:"), panelLevelScreenSaver)
	const allSpaces, stationary, ignoresCycle, fullScreenAux = 1 << 0, 1 << 4, 1 << 6, 1 << 8
	p.Send(sel("setCollectionBehavior:"), uint64(allSpaces|stationary|ignoresCycle|fullScreenAux))
	p.Send(sel("setIgnoresMouseEvents:"), true)
	p.Send(sel("setHidesOnDeactivate:"), false)
	p.Send(sel("setBecomesKeyOnlyIfNeeded:"), true)
	p.Send(sel("setCanHide:"), false)
	p.Send(sel("setHasShadow:"), false)
	p.Send(sel("setAnimationBehavior:"), 2) // NSWindowAnimationBehaviorNone
	p.Send(sel("setOpaque:"), false)
	p.Send(sel("setBackgroundColor:"), n.nsColor.Send(sel("clearColor")))
	p.Send(sel("setAlphaValue:"), 1.0)
	p.Send(sel("setFrame:display:"), s.frame, false)

	if drawProbe && s.frame.W >= ProbeInset && s.frame.H >= ProbeInset {
		content := p.Send(sel("contentView"))
		content.Send(sel("setWantsLayer:"), true)
		for cy := 0; cy < ProbeCells; cy++ {
			for cx := 0; cx < ProbeCells; cx++ {
				col := ProbeColorAt(cx, cy)
				// Cocoa origin is bottom-left: top row (cy=0) sits highest at y = ProbeInset - ProbeCell.
				r := nsRect{
					X: s.frame.W - ProbeInset + float64(cx*ProbeCell),
					Y: ProbeInset - float64((cy+1)*ProbeCell),
					W: ProbeCell,
					H: ProbeCell,
				}
				v := objc.ID(objc.GetClass("NSView")).Send(n.sAlloc).Send(sel("initWithFrame:"), r)
				v.Send(sel("setWantsLayer:"), true)
				c := srgbColor(col)
				v.Send(sel("layer")).Send(sel("setBackgroundColor:"), c.Send(sel("CGColor")))
				content.Send(sel("addSubview:"), v)
				v.Send(n.sRel)
			}
		}
	}

	p.Send(sel("orderFrontRegardless"))
	wnum := objc.Send[int](p, sel("windowNumber"))
	if wnum <= 0 {
		p.Send(sel("close"))
		p.Send(n.sRel)
		return curtainPanel{}, errors.New("privacy panel returned invalid windowNumber")
	}
	return curtainPanel{
		win:       p,
		windowID:  uint32(wnum),
		displayID: s.displayID,
		frame:     s.frame,
	}, nil
}

func (p curtainPanel) raiseBlack(alpha float64) {
	n := &privNative
	sel := n.sel
	p.win.Send(sel("setAlphaValue:"), alpha)
	content := p.win.Send(sel("contentView"))
	for _, v := range nsArrayIDs(content.Send(sel("subviews"))) {
		v.Send(sel("removeFromSuperview"))
	}
	p.win.Send(sel("setBackgroundColor:"), n.nsColor.Send(sel("blackColor")))
	p.win.Send(sel("setOpaque:"), true)

	mid := p.frame.H / 2
	lines := []struct {
		text string
		size float64
		grey byte
		up   bool
	}{
		{PanelTitle, 15, lineGrey, true},
		{"Hold Esc 1.5s to exit", 12, hintGrey, false},
	}
	for _, l := range lines {
		f := objc.ID(objc.GetClass("NSTextField")).Send(sel("labelWithString:"), nsStr(l.text))
		if f == 0 {
			continue
		}
		f.Send(sel("setFont:"), objc.ID(objc.GetClass("NSFont")).Send(sel("systemFontOfSize:"), l.size))
		f.Send(sel("setTextColor:"), greyColor(l.grey))
		f.Send(sel("sizeToFit"))
		r := objc.Send[nsRect](f, sel("frame"))
		r.X = math.Round((p.frame.W - r.W) / 2)
		if l.up {
			r.Y = math.Round(mid + 2)
		} else {
			r.Y = math.Round(mid - 6 - r.H)
		}
		f.Send(sel("setFrame:"), r)
		content.Send(sel("addSubview:"), f)
	}
	p.win.Send(sel("orderFrontRegardless"))
}

func (p curtainPanel) setAlpha(alpha float64) {
	if p.win != 0 {
		p.win.Send(privNative.sel("setAlphaValue:"), alpha)
	}
}

func (p *curtainPanel) close() {
	if p == nil || p.win == 0 {
		return
	}
	p.win.Send(privNative.sel("orderOut:"), 0)
	p.win.Send(privNative.sel("close"))
	p.win.Send(privNative.sRel)
	p.win = 0
}

func checkStoleFocus(panels []curtainPanel) bool {
	sel := privNative.sel
	for _, p := range panels {
		if p.win == 0 {
			continue
		}
		if objc.Send[bool](p.win, sel("isKeyWindow")) || objc.Send[bool](p.win, sel("isMainWindow")) {
			return true
		}
	}
	ws := objc.ID(objc.GetClass("NSWorkspace")).Send(sel("sharedWorkspace"))
	if fa := ws.Send(sel("frontmostApplication")); fa != 0 {
		if objc.Send[int](fa, sel("processIdentifier")) == os.Getpid() {
			return true
		}
	}
	return false
}

// RunHelperMain runs the dedicated `--privacy-curtain-helper` AppKit subprocess.
// Even if the parent `vela-screen-host` is SIGKILLed, this subprocess enforces:
//  1. stdin EOF / SIGTERM / SIGINT immediate teardown
//  2. independent heartbeat TTL watchdog (default 8s, configurable via --ttl-ms)
//  3. automatic lock-screen teardown (CGSSessionScreenIsLocked)
//  4. physical local Esc 1.5s hold escape (ignoring remote 0x56454C415343524E events)
func RunHelperMain(args []string, in io.Reader, out io.Writer) int {
	runtime.LockOSThread()

	var outMu sync.Mutex
	emit := func(ev HelperEvent) {
		outMu.Lock()
		defer outMu.Unlock()
		_ = json.NewEncoder(out).Encode(ev)
	}

	fs := flag.NewFlagSet("privacy-curtain-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	ttlMs := fs.Int("ttl-ms", int(DefaultTTL.Milliseconds()), "Heartbeat TTL timeout in ms")
	escHoldMs := fs.Int("esc-hold-ms", int(DefaultEscHold.Milliseconds()), "Physical Esc hold duration in ms")
	if err := fs.Parse(args); err != nil {
		emit(HelperEvent{Event: "error", Reason: err.Error()})
		return 1
	}
	ttl := max(200*time.Millisecond, time.Duration(*ttlMs)*time.Millisecond)
	escHold := max(200*time.Millisecond, time.Duration(*escHoldMs)*time.Millisecond)

	if err := loadAppKit(); err != nil {
		emit(HelperEvent{Event: "error", Reason: err.Error()})
		return 1
	}
	if IsScreenLocked() {
		emit(HelperEvent{Event: "error", Reason: "screen_locked"})
		return 1
	}

	sel := privNative.sel
	nsApp := objc.ID(objc.GetClass("NSApplication")).Send(sel("sharedApplication"))
	// Accessory policy renders borderless non-activating NSPanels cleanly across Spaces
	// with zero Dock icon and zero focus steal (verified in Slice 0 Exp 3).
	nsApp.Send(sel("setActivationPolicy:"), int64(1))

	mainQueue := make(chan func(), 64)
	runOnMain := func(fn func()) {
		done := make(chan struct{})
		mainQueue <- func() {
			defer close(done)
			fn()
		}
		<-done
	}

	timerCls, err := objc.RegisterClass("VelaPrivacyMainPump", objc.GetClass("NSObject"), nil, nil, []objc.MethodDef{
		{
			Cmd: sel("tick:"),
			Fn: func(_ objc.ID, _ objc.SEL, _ objc.ID) {
				for {
					select {
					case fn := <-mainQueue:
						fn()
					default:
						return
					}
				}
			},
		},
	})
	if err != nil {
		emit(HelperEvent{Event: "error", Reason: fmt.Sprintf("register pump class: %v", err)})
		return 1
	}
	pump := objc.ID(timerCls).Send(sel("new"))
	objc.ID(objc.GetClass("NSTimer")).Send(
		sel("scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:"),
		0.01, pump, sel("tick:"), objc.ID(0), true,
	)

	fsm := NewEscHoldFSM(escHold)
	activeEscFSM.Store(fsm)

	go func() {
		var panels []curtainPanel
		var initialLayout []ScreenLayoutEntry
		var tap eventTap
		var probeDisplayID uint32
		var probeRect capture.CGRect
		var stoleFocus bool
		var createErr error

		toLayout := func(screens []screenEntry) []ScreenLayoutEntry {
			out := make([]ScreenLayoutEntry, 0, len(screens))
			for _, s := range screens {
				out = append(out, ScreenLayoutEntry{
					DisplayID: s.displayID,
					X:         s.frame.X,
					Y:         s.frame.Y,
					W:         s.frame.W,
					H:         s.frame.H,
				})
			}
			return out
		}

		runOnMain(func() {
			screens := enumeratePhysicalScreens()
			if len(screens) == 0 {
				createErr = errors.New("no_physical_screen")
				return
			}
			initialLayout = toLayout(screens)
			// Pick primary physical screen for the 4x4 checkerboard self-proof.
			probeIdx := 0
			for i, s := range screens {
				if s.isMain {
					probeIdx = i
					break
				}
			}
			for i, s := range screens {
				p, err := createProbePanel(s, i == probeIdx)
				if err != nil {
					createErr = err
					for j := range panels {
						panels[j].close()
					}
					panels = nil
					return
				}
				panels = append(panels, p)
				if i == probeIdx {
					probeDisplayID = s.displayID
					// Display-local top-left origin coordinates matching SCStream sourceRect.
					probeRect = capture.CGRect{
						X: s.frame.W - ProbeInset,
						Y: s.frame.H - ProbeInset,
						W: ProbeSide,
						H: ProbeSide,
					}
				}
			}
			tap = openListenTap()
			stoleFocus = checkStoleFocus(panels)
		})

		if createErr != nil {
			emit(HelperEvent{Event: "error", Reason: createErr.Error()})
			os.Exit(1)
		}

		var shutdownOnce sync.Once
		shutdown := func(reason string, sendEvent bool) {
			shutdownOnce.Do(func() {
				runOnMain(func() {
					tap.close()
					for i := range panels {
						panels[i].close()
					}
					panels = nil
				})
				activeEscFSM.Store(nil)
				if sendEvent {
					emit(HelperEvent{Event: "lowered", Reason: reason})
				}
				os.Exit(0)
			})
		}

		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
		go func() {
			<-sigCh
			shutdown("signal", true)
		}()

		var lastBeat atomic.Int64
		lastBeat.Store(time.Now().UnixNano())

		windowIDs := make([]uint32, 0, len(panels))
		for _, p := range panels {
			windowIDs = append(windowIDs, p.windowID)
		}
		escMode := "event_tap"
		if tap.port == 0 {
			escMode = "polled_fallback"
		}
		emit(HelperEvent{
			Event:          "ready",
			WindowIDs:      windowIDs,
			ProbeDisplayID: probeDisplayID,
			ProbeRect:      &probeRect,
			EscTapMode:     escMode,
			StoleFocus:     stoleFocus,
		})

		// Independent safety watchdog: TTL + Lock screen + Physical Esc 1.5s hold +
		// physical display configuration reconciliation (fail closed on display hot-plug/resize).
		go func() {
			tick := time.NewTicker(watchdogTick)
			defer tick.Stop()
			tickCount := 0
			for range tick.C {
				tickCount++
				now := time.Now()
				if IsScreenLocked() {
					shutdown("screen_locked", true)
					return
				}
				if now.Sub(time.Unix(0, lastBeat.Load())) >= ttl {
					shutdown("ttl_expired", true)
					return
				}
				polling := tap.port == 0 || (privNative.secInput != nil && privNative.secInput())
				if polling {
					// Fallback key state polling when no event tap or Secure Event Input active.
					pressed := privNative.keyState(1, uint16(EscKeyCode))
					if fsm.OnPollState(pressed, now) {
						shutdown("local_escape", true)
						return
					}
				} else {
					if fsm.DegradedPolling() {
						fsm.OnExitPolling(privNative.keyState(1, uint16(EscKeyCode)))
					}
					if fsm.IsHeld(now) {
						shutdown("local_escape", true)
						return
					}
				}
				if tickCount%5 == 0 {
					var curLayout []ScreenLayoutEntry
					runOnMain(func() {
						curLayout = toLayout(enumeratePhysicalScreens())
					})
					if !SameScreenLayout(initialLayout, curLayout) {
						shutdown("displays_changed", true)
						return
					}
				}
			}
		}()

		// Read commands from parent stdin; EOF triggers immediate panel destruction.
		sc := bufio.NewScanner(in)
		for sc.Scan() {
			var cmd HelperCommand
			if json.Unmarshal(sc.Bytes(), &cmd) != nil {
				continue
			}
			switch cmd.Cmd {
			case "heartbeat":
				lastBeat.Store(time.Now().UnixNano())
			case "raise":
				lastBeat.Store(time.Now().UnixNano())
				layoutChanged := false
				runOnMain(func() {
					if !SameScreenLayout(initialLayout, toLayout(enumeratePhysicalScreens())) {
						layoutChanged = true
						return
					}
					for _, p := range panels {
						p.raiseBlack(0.0)
					}
				})
				if layoutChanged {
					shutdown("displays_changed", true)
					return
				}
				// Smooth ~160ms ease-out fade to solid black.
				steps := max(1, int(fadeInDuration/fadeStepInterval))
				for step := 1; step <= steps; step++ {
					t := float64(step) / float64(steps)
					alpha := 1.0 - math.Pow(1.0-t, 4)
					runOnMain(func() {
						for _, p := range panels {
							p.setAlpha(alpha)
						}
					})
					time.Sleep(fadeStepInterval)
				}
				emit(HelperEvent{Event: "raised"})
			case "lower":
				reason := cmd.Reason
				if reason == "" {
					reason = "viewer_requested"
				}
				shutdown(reason, true)
				return
			}
		}

		// Stdin EOF (parent exited or SIGKILLed) -> immediate teardown.
		shutdown("parent_eof", false)
	}()

	nsApp.Send(sel("run"))
	return 0
}
