//go:build darwin

package capture

import (
	"context"
	"errors"
	"fmt"
	"math"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/audio"
)

type cmTime struct {
	Value     int64
	Timescale int32
	Flags     uint32
	Epoch     int64
}

type asbd struct {
	SampleRate       float64
	FormatID         uint32
	FormatFlags      uint32
	BytesPerPacket   uint32
	FramesPerPacket  uint32
	BytesPerFrame    uint32
	ChannelsPerFrame uint32
	BitsPerChannel   uint32
	Reserved         uint32
}

type abl2 struct {
	Number uint32
	_      uint32
	B      [2]struct {
		Channels uint32
		Size     uint32
		Data     uintptr
	}
}

const (
	outScreen      = 0 // SCStreamOutputTypeScreen
	outAudio       = 1 // SCStreamOutputTypeAudio
	frameComplete  = 0 // SCFrameStatusComplete
	cfNumberSInt64 = 4
	fmtLPCM        = 0x6c70636d
	nonInterleaved = 1 << 5
)

var sckLib struct {
	once sync.Once
	err  error

	cgMainDisplay       func() uint32
	cgActiveList        func(maxDisplays uint32, activeDisplays *uint32, displayCount *uint32) int32
	cgDisplayBounds     func(display uint32) CGRect
	cgPixelsWide        func(display uint32) uintptr
	cgPixelsHigh        func(display uint32) uintptr
	cgCopyDisplayMode   func(display uint32) uintptr
	cgModePixelWidth    func(mode uintptr) uintptr
	cgModeWidth         func(mode uintptr) uintptr
	cgModeRelease       func(mode uintptr)

	cfRelease     func(p uintptr)
	cfArrayCount  func(a uintptr) int
	cfArrayAt     func(a uintptr, i int) uintptr
	cfDictGet     func(d, k uintptr) uintptr
	cfNumberGet   func(n uintptr, typ int, out unsafe.Pointer) bool
	pbRetain      func(pb uintptr) uintptr
	pbRelease     func(pb uintptr)
	pbWidth       func(pb uintptr) uintptr
	pbHeight      func(pb uintptr) uintptr
	pbFormat      func(pb uintptr) uint32
	pbLock        func(pb uintptr, flags uint64) int32
	pbUnlock      func(pb uintptr, flags uint64) int32
	pbBase        func(pb uintptr) uintptr
	pbRow         func(pb uintptr) uintptr
	pbPlaneBase   func(pb, plane uintptr) uintptr
	pbPlaneRow    func(pb, plane uintptr) uintptr
	pbSurface     func(pb uintptr) uintptr
	surfUse       func(surf uintptr)
	surfFree      func(surf uintptr)
	sbImage       func(sbuf uintptr) uintptr
	sbAttachments func(sbuf uintptr, create bool) uintptr
	sbFormat      func(sbuf uintptr) uintptr
	sbNumSamples  func(sbuf uintptr) int64
	sbAudioList   func(sbuf uintptr, sizeOut *uintptr, abl unsafe.Pointer, ablSize uintptr, a1, a2 uintptr, flags uint32, bb *uintptr) int32
	audioASBD     func(desc uintptr) uintptr
	queueCreate   func(label string, attr uintptr) uintptr
	queueRelease  func(obj uintptr)

	kFrameStatus uintptr
	outClass     objc.Class
	live         sync.Map // objc.ID -> *sckStream

	sel      func(string) objc.SEL
	sNew     objc.SEL
	sAlloc   objc.SEL
	sRelease objc.SEL
	sRetain  objc.SEL
}

func cptr(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }

// Load initializes CoreGraphics/ScreenCaptureKit via purego.
// Critically calls CGMainDisplayID() once to satisfy macOS 26.5 CGS_REQUIRE_INIT
// before any SCContentFilter / SCShareableContent call in a headless CLI.
func Load() error {
	sckLib.once.Do(func() {
		v := &sckLib
		open := func(path string) uintptr {
			if v.err != nil {
				return 0
			}
			h, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_GLOBAL)
			if err != nil {
				v.err = fmt.Errorf("dlopen %s: %w", path, err)
			}
			return h
		}
		fw := func(name string) string { return "/System/Library/Frameworks/" + name + ".framework/" + name }
		sck := open(fw("ScreenCaptureKit"))
		cg := open(fw("CoreGraphics"))
		cf := open(fw("CoreFoundation"))
		cm := open(fw("CoreMedia"))
		cv := open(fw("CoreVideo"))
		sys := open("/usr/lib/libSystem.B.dylib")
		if v.err != nil {
			return
		}

		reg := func(fptr any, h uintptr, name string) {
			p, err := purego.Dlsym(h, name)
			if err != nil {
				if v.err == nil {
					v.err = fmt.Errorf("dlsym %s: %w", name, err)
				}
				return
			}
			purego.RegisterFunc(fptr, p)
		}

		reg(&v.cgMainDisplay, cg, "CGMainDisplayID")
		reg(&v.cgActiveList, cg, "CGGetActiveDisplayList")
		reg(&v.cgDisplayBounds, cg, "CGDisplayBounds")
		reg(&v.cgPixelsWide, cg, "CGDisplayPixelsWide")
		reg(&v.cgPixelsHigh, cg, "CGDisplayPixelsHigh")
		reg(&v.cgCopyDisplayMode, cg, "CGDisplayCopyDisplayMode")
		reg(&v.cgModePixelWidth, cg, "CGDisplayModeGetPixelWidth")
		reg(&v.cgModeWidth, cg, "CGDisplayModeGetWidth")
		reg(&v.cgModeRelease, cg, "CGDisplayModeRelease")
		if v.err != nil {
			return
		}
		// Slice 0 hard fix #1: initialize SkyLight/CGS before any SCContentFilter call.
		_ = v.cgMainDisplay()

		reg(&v.cfRelease, cf, "CFRelease")
		reg(&v.cfArrayCount, cf, "CFArrayGetCount")
		reg(&v.cfArrayAt, cf, "CFArrayGetValueAtIndex")
		reg(&v.cfDictGet, cf, "CFDictionaryGetValue")
		reg(&v.cfNumberGet, cf, "CFNumberGetValue")
		reg(&v.pbRetain, cv, "CVPixelBufferRetain")
		reg(&v.pbRelease, cv, "CVPixelBufferRelease")
		reg(&v.pbWidth, cv, "CVPixelBufferGetWidth")
		reg(&v.pbHeight, cv, "CVPixelBufferGetHeight")
		reg(&v.pbFormat, cv, "CVPixelBufferGetPixelFormatType")
		reg(&v.pbLock, cv, "CVPixelBufferLockBaseAddress")
		reg(&v.pbUnlock, cv, "CVPixelBufferUnlockBaseAddress")
		reg(&v.pbBase, cv, "CVPixelBufferGetBaseAddress")
		reg(&v.pbRow, cv, "CVPixelBufferGetBytesPerRow")
		reg(&v.pbPlaneBase, cv, "CVPixelBufferGetBaseAddressOfPlane")
		reg(&v.pbPlaneRow, cv, "CVPixelBufferGetBytesPerRowOfPlane")
		reg(&v.sbImage, cm, "CMSampleBufferGetImageBuffer")
		reg(&v.sbAttachments, cm, "CMSampleBufferGetSampleAttachmentsArray")
		reg(&v.sbFormat, cm, "CMSampleBufferGetFormatDescription")
		reg(&v.sbNumSamples, cm, "CMSampleBufferGetNumSamples")
		reg(&v.sbAudioList, cm, "CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer")
		reg(&v.audioASBD, cm, "CMAudioFormatDescriptionGetStreamBasicDescription")
		reg(&v.queueCreate, sys, "dispatch_queue_create")
		reg(&v.queueRelease, sys, "dispatch_release")
		if v.err != nil {
			return
		}

		if ios, err := purego.Dlopen(fw("IOSurface"), purego.RTLD_NOW|purego.RTLD_GLOBAL); err == nil {
			ps, e1 := purego.Dlsym(cv, "CVPixelBufferGetIOSurface")
			pu, e2 := purego.Dlsym(ios, "IOSurfaceIncrementUseCount")
			pf, e3 := purego.Dlsym(ios, "IOSurfaceDecrementUseCount")
			if e1 == nil && e2 == nil && e3 == nil {
				purego.RegisterFunc(&v.pbSurface, ps)
				purego.RegisterFunc(&v.surfUse, pu)
				purego.RegisterFunc(&v.surfFree, pf)
			}
		}
		if p, err := purego.Dlsym(sck, "SCStreamFrameInfoStatus"); err == nil && p != 0 {
			v.kFrameStatus = **(**uintptr)(unsafe.Pointer(&p))
		}
		if objc.GetClass("SCStream") == 0 {
			v.err = errors.New("ScreenCaptureKit SCStream class missing (macOS 12.3+ required)")
			return
		}
		v.sel = objc.RegisterName
		v.sNew = v.sel("new")
		v.sAlloc = v.sel("alloc")
		v.sRelease = v.sel("release")
		v.sRetain = v.sel("retain")

		var protos []*objc.Protocol
		for _, name := range []string{"SCStreamOutput", "SCStreamDelegate"} {
			if p := objc.GetProtocol(name); p != nil {
				protos = append(protos, p)
			}
		}
		v.outClass, v.err = objc.RegisterClass("VelaScreenHostSCKOutput", objc.GetClass("NSObject"), protos, nil, []objc.MethodDef{
			{Cmd: v.sel("stream:didOutputSampleBuffer:ofType:"), Fn: onSample},
			{Cmd: v.sel("stream:didStopWithError:"), Fn: onStop},
		})
	})
	return sckLib.err
}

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

func goString(id objc.ID) string {
	if id == 0 {
		return ""
	}
	p := objc.Send[uintptr](id, sckLib.sel("UTF8String"))
	if p == 0 {
		return ""
	}
	n := 0
	for *(*byte)(cptr(p + uintptr(n))) != 0 {
		n++
	}
	return string(unsafe.Slice((*byte)(cptr(p)), n))
}

func nsError(err objc.ID) error {
	if err == 0 {
		return nil
	}
	code := objc.Send[int](err, sckLib.sel("code"))
	return fmt.Errorf("%s (%d)", goString(err.Send(sckLib.sel("localizedDescription"))), code)
}

func nsArray(a objc.ID) []objc.ID {
	if a == 0 {
		return nil
	}
	n := objc.Send[uint64](a, sckLib.sel("count"))
	out := make([]objc.ID, 0, n)
	for i := uint64(0); i < n; i++ {
		out = append(out, a.Send(sckLib.sel("objectAtIndex:"), i))
	}
	return out
}

func responds(id objc.ID, sel string) bool {
	return objc.Send[bool](id, objc.RegisterName("respondsToSelector:"), objc.RegisterName(sel))
}

// ListDisplays enumerates active macOS displays via CoreGraphics without
// triggering Screen Recording TCC prompts.
func ListDisplays() ([]DisplayInfo, error) {
	if err := Load(); err != nil {
		return nil, err
	}
	mainID := sckLib.cgMainDisplay()
	var ids [16]uint32
	var count uint32
	if st := sckLib.cgActiveList(uint32(len(ids)), &ids[0], &count); st != 0 {
		return nil, fmt.Errorf("CGGetActiveDisplayList: %d", st)
	}
	out := make([]DisplayInfo, 0, count)
	for i := uint32(0); i < count; i++ {
		id := ids[i]
		b := sckLib.cgDisplayBounds(id)
		pw := int(sckLib.cgPixelsWide(id))
		ph := int(sckLib.cgPixelsHigh(id))
		w := int(math.Round(b.W))
		h := int(math.Round(b.H))
		scale := 1.0
		if mode := sckLib.cgCopyDisplayMode(id); mode != 0 {
			mw := sckLib.cgModeWidth(mode)
			mpw := sckLib.cgModePixelWidth(mode)
			sckLib.cgModeRelease(mode)
			if mw > 0 && mpw > 0 {
				scale = math.Round((float64(mpw)/float64(mw))*10) / 10
			}
		} else if w > 0 && pw > 0 {
			scale = math.Round((float64(pw)/float64(w))*10) / 10
		}
		if w <= 0 {
			w = pw
		}
		if h <= 0 {
			h = ph
		}
		name := "Main Display"
		if id != mainID {
			name = fmt.Sprintf("Display %d", i+1)
		}
		out = append(out, DisplayInfo{
			DisplayID: id,
			Name:      name,
			Width:     w,
			Height:    h,
			Scale:     scale,
			Primary:   id == mainID,
			Frame:     b,
		})
	}
	return out, nil
}

// MainDisplayID returns the active main display ID.
func MainDisplayID() uint32 {
	if Load() != nil {
		return 0
	}
	return sckLib.cgMainDisplay()
}

func shareableContent(onScreenOnly bool) (objc.ID, error) {
	if err := Load(); err != nil {
		return 0, err
	}
	type res struct {
		content objc.ID
		err     error
	}
	ch := make(chan res, 1)
	block := objc.NewBlock(func(_ objc.Block, content, nserr objc.ID) {
		if content != 0 {
			content.Send(sckLib.sRetain)
		}
		ch <- res{content, nsError(nserr)}
	})
	defer block.Release()
	pool(func() {
		objc.ID(objc.GetClass("SCShareableContent")).Send(
			sckLib.sel("getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:"),
			true, onScreenOnly, block,
		)
	})
	select {
	case r := <-ch:
		if r.err != nil {
			if r.content != 0 {
				r.content.Send(sckLib.sRelease)
			}
			return 0, r.err
		}
		if r.content == 0 {
			return 0, errors.New("SCShareableContent returned nil")
		}
		return r.content, nil
	case <-time.After(10 * time.Second):
		return 0, errors.New("SCShareableContent timed out")
	}
}

// ListWindows enumerates on-screen layer-0 windows via ScreenCaptureKit.
func ListWindows() ([]WindowInfo, error) {
	content, err := shareableContent(true)
	if err != nil {
		return nil, err
	}
	defer pool(func() { content.Send(sckLib.sRelease) })
	mainID := MainDisplayID()
	var out []WindowInfo
	pool(func() {
		sel := sckLib.sel
		for _, w := range nsArray(content.Send(sel("windows"))) {
			layer := objc.Send[int](w, sel("windowLayer"))
			if layer != 0 {
				continue
			}
			var pid int32
			var appName, bundleID string
			if app := w.Send(sel("owningApplication")); app != 0 {
				pid = objc.Send[int32](app, sel("processID"))
				appName = goString(app.Send(sel("applicationName")))
				bundleID = goString(app.Send(sel("bundleIdentifier")))
			}
			out = append(out, WindowInfo{
				WindowID:  objc.Send[uint32](w, sel("windowID")),
				PID:       pid,
				App:       appName,
				BundleID:  bundleID,
				Title:     goString(w.Send(sel("title"))),
				Layer:     layer,
				Frame:     objc.Send[CGRect](w, sel("frame")),
				DisplayID: mainID,
			})
		}
	})
	return out, nil
}

type sckFrame struct {
	pb   uintptr
	surf uintptr
	w, h int
	refs atomic.Int32
}

func newSCKFrame(pb uintptr) *sckFrame {
	f := &sckFrame{
		pb: pb,
		w:  int(sckLib.pbWidth(pb)),
		h:  int(sckLib.pbHeight(pb)),
	}
	if sckLib.pbSurface != nil {
		if f.surf = sckLib.pbSurface(pb); f.surf != 0 {
			sckLib.surfUse(f.surf)
		}
	}
	f.refs.Store(1)
	return f
}

func (f *sckFrame) PixelBuffer() uintptr { return f.pb }
func (f *sckFrame) Size() (int, int)     { return f.w, f.h }
func (f *sckFrame) Retain()              { f.refs.Add(1) }

func (f *sckFrame) Release() {
	if f.refs.Add(-1) == 0 {
		if f.surf != 0 {
			sckLib.surfFree(f.surf)
		}
		sckLib.pbRelease(f.pb)
	}
}

// EncodeJPEG converts the underlying CVPixelBuffer (420v NV12 or BGRA) into a
// compact JPEG image for fallback delivery before WebRTC media is flowing.
func (f *sckFrame) EncodeJPEG(maxWidth int, quality int) ([]byte, int, int, error) {
	if f.w < 2 || f.h < 2 {
		return nil, 0, 0, fmt.Errorf("invalid frame dimensions %dx%d", f.w, f.h)
	}
	const readOnly = 1
	if sckLib.pbLock(f.pb, readOnly) != 0 {
		return nil, 0, 0, errors.New("CVPixelBufferLockBaseAddress failed")
	}
	defer sckLib.pbUnlock(f.pb, readOnly)

	switch pix := sckLib.pbFormat(f.pb); pix {
	case Pix420v, Pix420f:
		yBase := sckLib.pbPlaneBase(f.pb, 0)
		yRow := int(sckLib.pbPlaneRow(f.pb, 0))
		uvBase := sckLib.pbPlaneBase(f.pb, 1)
		uvRow := int(sckLib.pbPlaneRow(f.pb, 1))
		if yBase == 0 || uvBase == 0 || yRow < f.w {
			return nil, 0, 0, errors.New("CVPixelBuffer missing NV12 plane base")
		}
		uvRows := (f.h + 1) / 2
		yPlane := unsafe.Slice((*byte)(cptr(yBase)), f.h*yRow)
		uvPlane := unsafe.Slice((*byte)(cptr(uvBase)), uvRows*uvRow)
		return encodeNV12PlanesToJPEG(f.w, f.h, yRow, yPlane, uvRow, uvPlane, maxWidth, quality)
	case PixBGRA:
		base := sckLib.pbBase(f.pb)
		row := int(sckLib.pbRow(f.pb))
		if base == 0 || row < f.w*4 {
			return nil, 0, 0, errors.New("CVPixelBuffer missing BGRA base")
		}
		bgra := unsafe.Slice((*byte)(cptr(base)), f.h*row)
		return encodeBGRAPlanesToJPEG(f.w, f.h, row, bgra, maxWidth, quality)
	default:
		return nil, 0, 0, fmt.Errorf("unsupported CVPixelBuffer format 0x%08x for JPEG encoding", pix)
	}
}

func (f *sckFrame) copyBGRA(wantW, wantH int) ([]byte, error) {
	if f.w < wantW || f.h < wantH || wantW < 1 || wantH < 1 {
		return nil, fmt.Errorf("frame %dx%d smaller than requested %dx%d", f.w, f.h, wantW, wantH)
	}
	const readOnly = 1
	if sckLib.pbLock(f.pb, readOnly) != 0 {
		return nil, errors.New("CVPixelBufferLockBaseAddress failed")
	}
	defer sckLib.pbUnlock(f.pb, readOnly)
	if pix := sckLib.pbFormat(f.pb); pix != PixBGRA {
		return nil, fmt.Errorf("unexpected pixel format 0x%08x (want BGRA)", pix)
	}
	base := sckLib.pbBase(f.pb)
	row := int(sckLib.pbRow(f.pb))
	if base == 0 || row < wantW*4 {
		return nil, errors.New("CVPixelBuffer missing BGRA base")
	}
	out := make([]byte, wantW*wantH*4)
	for y := 0; y < wantH; y++ {
		src := unsafe.Slice((*byte)(cptr(base+uintptr(y)*uintptr(row))), wantW*4)
		copy(out[y*wantW*4:(y+1)*wantW*4], src)
	}
	return out, nil
}

func buildDisplayFilter(content, display objc.ID, excludeIDs []uint32) (objc.ID, int) {
	sel := sckLib.sel
	arr := objc.ID(objc.GetClass("NSMutableArray")).Send(sel("array"))
	found := 0
	if len(excludeIDs) > 0 {
		want := make(map[uint32]bool, len(excludeIDs))
		for _, id := range excludeIDs {
			want[id] = true
		}
		for _, w := range nsArray(content.Send(sel("windows"))) {
			wid := objc.Send[uint32](w, sel("windowID"))
			if want[wid] {
				arr.Send(sel("addObject:"), w)
				found++
			}
		}
	}
	filter := objc.ID(objc.GetClass("SCContentFilter")).Send(sckLib.sAlloc).Send(sel("initWithDisplay:excludingWindows:"), display, arr)
	return filter, len(excludeIDs) - found
}

const (
	displayLookupMaxAttempts = 20
	displayLookupRetryDelay  = 100 * time.Millisecond
)

func shareableContentWithDisplay(ctx context.Context, displayID uint32, excludeIDs []uint32) (objc.ID, error) {
	if err := Load(); err != nil {
		return 0, err
	}
	var lastMissingExcl int
	var sawDisplay bool
	sc, found, err := RetryUntilFoundCtx(ctx, displayLookupMaxAttempts, displayLookupRetryDelay, func(_ int) (objc.ID, bool, error) {
		content, err := shareableContent(true)
		if err != nil {
			return 0, false, err
		}
		hasDisplay := false
		missingExcl := 0
		pool(func() {
			sel := sckLib.sel
			for _, d := range nsArray(content.Send(sel("displays"))) {
				if objc.Send[uint32](d, sel("displayID")) == displayID {
					hasDisplay = true
					if len(excludeIDs) > 0 {
						f, miss := buildDisplayFilter(content, d, excludeIDs)
						if f != 0 {
							f.Send(sckLib.sRelease)
						}
						missingExcl = miss
					}
					break
				}
			}
		})
		if hasDisplay && missingExcl == 0 {
			return content, true, nil
		}
		sawDisplay = hasDisplay
		lastMissingExcl = missingExcl
		pool(func() { content.Send(sckLib.sRelease) })
		return 0, false, nil
	})
	if err != nil {
		return 0, err
	}
	if !found {
		if !sawDisplay {
			return 0, fmt.Errorf("%w (display=%d window=0)", ErrSourceNotFound, displayID)
		}
		return 0, fmt.Errorf("ScreenCaptureKit missing %d of excluded windows %v", lastMissingExcl, excludeIDs)
	}
	return sc, nil
}

func shareableContentWithWindows(ids []uint32) (objc.ID, error) {
	if err := Load(); err != nil {
		return 0, err
	}
	if len(ids) == 0 {
		return shareableContent(true)
	}
	for try := 0; ; try++ {
		sc, err := shareableContent(true)
		if err != nil {
			return 0, err
		}
		missing := 0
		pool(func() {
			ds := nsArray(sc.Send(sckLib.sel("displays")))
			if len(ds) == 0 {
				missing = -1
				return
			}
			f, miss := buildDisplayFilter(sc, ds[0], ids)
			if f != 0 {
				f.Send(sckLib.sRelease)
			}
			missing = miss
		})
		if missing == 0 {
			return sc, nil
		}
		pool(func() { sc.Send(sckLib.sRelease) })
		if missing < 0 {
			return 0, errors.New("ScreenCaptureKit lists no displays")
		}
		if try >= 20 {
			return 0, fmt.Errorf("ScreenCaptureKit missing %d of excluded windows %v", missing, ids)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func applyExcludedWindowsLocked(ids []uint32) error {
	if err := Load(); err != nil {
		return err
	}
	var content objc.ID
	if len(ids) == 0 {
		sc, err := shareableContent(true)
		if err != nil {
			return nil
		}
		hasDisplays := false
		pool(func() {
			hasDisplays = len(nsArray(sc.Send(sckLib.sel("displays")))) > 0
		})
		if !hasDisplays {
			pool(func() { sc.Send(sckLib.sRelease) })
			return nil
		}
		content = sc
	} else {
		sc, err := shareableContentWithWindows(ids)
		if err != nil {
			return err
		}
		content = sc
	}
	defer pool(func() { content.Send(sckLib.sRelease) })

	var errs []error
	sckLib.live.Range(func(_, v any) bool {
		st := v.(*sckStream)
		if st.opts.DisplayID == 0 || st.opts.IgnoreGlobalExclusions || st.stopped.Load() {
			return true
		}
		if err := st.updateFilter(content, ids); err != nil {
			errs = append(errs, fmt.Errorf("display %d: %w", st.opts.DisplayID, err))
		}
		return true
	})
	return errors.Join(errs...)
}

func (c *sckStream) updateFilter(content objc.ID, excludeIDs []uint32) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stopped.Load() || c.stream == 0 {
		return nil
	}
	var filter objc.ID
	missing := 0
	pool(func() {
		for _, d := range nsArray(content.Send(sckLib.sel("displays"))) {
			if objc.Send[uint32](d, sckLib.sel("displayID")) == c.opts.DisplayID {
				filter, missing = buildDisplayFilter(content, d, excludeIDs)
				break
			}
		}
	})
	if filter == 0 {
		return ErrSourceNotFound
	}
	defer pool(func() { filter.Send(sckLib.sRelease) })
	if missing > 0 {
		return fmt.Errorf("SCContentFilter missing %d excluded windows %v", missing, excludeIDs)
	}
	if !responds(c.stream, "updateContentFilter:completionHandler:") {
		return errors.New("SCStream does not support updateContentFilter")
	}
	ch := make(chan error, 1)
	block := objc.NewBlock(func(_ objc.Block, nserr objc.ID) { ch <- nsError(nserr) })
	defer block.Release()
	pool(func() {
		c.stream.Send(sckLib.sel("updateContentFilter:completionHandler:"), filter, block)
	})
	select {
	case err := <-ch:
		return err
	case <-time.After(10 * time.Second):
		return errors.New("SCStream updateContentFilter timed out")
	}
}

// ProbeDisplayPatch captures a single outW x outH sRGB BGRA patch from displayID
// at display-local rect (top-left origin), optionally applying the global
// privacy curtain exclusion list.
func ProbeDisplayPatch(displayID uint32, rect CGRect, outW, outH int, useExclusions bool) ([]byte, error) {
	if displayID == 0 || rect.W <= 0 || rect.H <= 0 || outW < 1 || outH < 1 {
		return nil, errors.New("invalid display probe patch arguments")
	}
	got := make(chan []byte, 1)
	r := rect
	st, err := Start(Options{
		DisplayID:              displayID,
		Width:                  outW,
		Height:                 outH,
		FPS:                    30,
		PixelFormat:            PixBGRA,
		HideCursor:             true,
		SourceRect:             &r,
		ColorSpaceSRGB:         true,
		IgnoreGlobalExclusions: !useExclusions,
		OnFrame: func(f Frame) {
			sf, ok := f.(*sckFrame)
			if !ok {
				return
			}
			px, err := sf.copyBGRA(outW, outH)
			if err == nil {
				select {
				case got <- px:
				default:
				}
			}
		},
	})
	if err != nil {
		return nil, err
	}
	defer st.Stop()

	select {
	case px := <-got:
		return px, nil
	case <-time.After(3 * time.Second):
		return nil, errors.New("ScreenCaptureKit probe timed out waiting for frame")
	}
}

type sckStream struct {
	opts       Options
	stream     objc.ID
	output     objc.ID
	w, h       int
	srcW, srcH float64
	audioOn    bool
	mu         sync.Mutex
	stopped    atomic.Bool
	sampleAt   atomic.Int64
	pcm        []float32
}

func (c *sckStream) Size() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.w, c.h
}

func (c *sckStream) AudioActive() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.audioOn
}

func (c *sckStream) LastSampleAt() time.Time {
	if ns := c.sampleAt.Load(); ns != 0 {
		return time.Unix(0, ns)
	}
	return time.Time{}
}

// Start opens a ScreenCaptureKit stream for a display or independent window.
func Start(opts Options) (Stream, error) {
	if opts.DisplayID == 0 && opts.WindowID == 0 {
		return nil, errors.New("capture requires DisplayID or WindowID")
	}
	if opts.FPS <= 0 {
		opts.FPS = 30
	}
	if opts.PixelFormat == 0 {
		opts.PixelFormat = Pix420v
	}
	// Snapshot global exclusions BEFORE fetching SCShareableContent so content is
	// guaranteed to be at least as fresh as excludeIDs, and fail loudly if any
	// excluded window is missing.
	var excludeIDs []uint32
	var excludeVer uint64
	trackExclusions := !opts.IgnoreGlobalExclusions && opts.WindowID == 0
	if trackExclusions {
		excludeIDs, excludeVer = getExcludedWindowsWithVersion()
	}

	var content objc.ID
	var err error
	if opts.WindowID == 0 && opts.DisplayID != 0 {
		content, err = shareableContentWithDisplay(opts.Ctx, opts.DisplayID, excludeIDs)
	} else if trackExclusions && len(excludeIDs) > 0 {
		content, err = shareableContentWithWindows(excludeIDs)
	} else {
		content, err = shareableContent(true)
	}
	if err != nil {
		return nil, err
	}
	defer pool(func() { content.Send(sckLib.sRelease) })

	c := &sckStream{opts: opts}
	var startErr error
	pool(func() {
		sel := sckLib.sel
		var filter objc.ID
		missingExcl := 0
		if opts.WindowID != 0 {
			for _, w := range nsArray(content.Send(sel("windows"))) {
				if objc.Send[uint32](w, sel("windowID")) == opts.WindowID {
					filter = objc.ID(objc.GetClass("SCContentFilter")).Send(sckLib.sAlloc).Send(sel("initWithDesktopIndependentWindow:"), w)
					break
				}
			}
		} else {
			for _, d := range nsArray(content.Send(sel("displays"))) {
				if objc.Send[uint32](d, sel("displayID")) == opts.DisplayID {
					filter, missingExcl = buildDisplayFilter(content, d, excludeIDs)
					break
				}
			}
		}
		if filter == 0 {
			startErr = fmt.Errorf("%w (display=%d window=%d)", ErrSourceNotFound, opts.DisplayID, opts.WindowID)
			return
		}
		defer filter.Send(sckLib.sRelease)
		if missingExcl > 0 {
			startErr = fmt.Errorf("SCContentFilter missing %d excluded windows %v", missingExcl, excludeIDs)
			return
		}

		srcW, srcH := 0.0, 0.0
		if responds(filter, "contentRect") {
			r := objc.Send[CGRect](filter, sel("contentRect"))
			scale := 1.0
			if responds(filter, "pointPixelScale") {
				if ps := float64(objc.Send[float32](filter, sel("pointPixelScale"))); ps > 0 {
					scale = ps
				}
			}
			srcW = r.W * scale
			srcH = r.H * scale
		}
		if srcW < 2 || srcH < 2 {
			if opts.WindowID == 0 && opts.DisplayID != 0 {
				b := sckLib.cgDisplayBounds(opts.DisplayID)
				if b.W >= 2 && b.H >= 2 {
					scale := 1.0
					if mode := sckLib.cgCopyDisplayMode(opts.DisplayID); mode != 0 {
						mw := sckLib.cgModeWidth(mode)
						mpw := sckLib.cgModePixelWidth(mode)
						sckLib.cgModeRelease(mode)
						if mw > 0 && mpw > 0 {
							scale = float64(mpw) / float64(mw)
						}
					}
					srcW = b.W * scale
					srcH = b.H * scale
				}
			}
		}
		if srcW < 2 || srcH < 2 {
			srcW, srcH = 1920, 1080
		}
		c.srcW, c.srcH = srcW, srcH

		var w, h int
		if opts.SourceRect != nil && opts.Width > 0 && opts.Height > 0 {
			// Exact dimensions for Display Patch probes (e.g. 128x128 4x4 checkerboard).
			w, h = max(opts.Width, 1), max(opts.Height, 1)
		} else {
			w, h = FitCaptureSize(srcW, srcH, opts.Width, opts.Height)
		}
		c.w, c.h = w, h
		c.audioOn = opts.Audio

		cfg := c.makeConfig(w, h, opts.FPS)
		defer cfg.Send(sckLib.sRelease)

		c.output = objc.ID(sckLib.outClass).Send(sckLib.sNew)
		c.stream = objc.ID(objc.GetClass("SCStream")).Send(sckLib.sAlloc).Send(sel("initWithFilter:configuration:delegate:"), filter, cfg, c.output)
		if c.stream == 0 {
			startErr = errors.New("SCStream init failed")
			return
		}
		queue := sckLib.queueCreate("dev.vela.screen-host.sck\x00", 0)
		if queue != 0 {
			defer sckLib.queueRelease(queue)
		}
		var nserr objc.ID
		if !objc.Send[bool](c.stream, sel("addStreamOutput:type:sampleHandlerQueue:error:"), c.output, outScreen, queue, unsafe.Pointer(&nserr)) {
			startErr = fmt.Errorf("addStreamOutput(screen): %v", nsError(nserr))
			return
		}
		if c.audioOn {
			nserr = 0
			if !objc.Send[bool](c.stream, sel("addStreamOutput:type:sampleHandlerQueue:error:"), c.output, outAudio, queue, unsafe.Pointer(&nserr)) {
				c.audioOn = false
			}
		}
	})
	if startErr == nil {
		// Atomically register stream in sckLib.live with exclusion state so a
		// concurrent SetExcludedWindows can never miss this stream.
		var needReconcile bool
		var reconcileIDs []uint32
		if trackExclusions {
			exclState.mu.Lock()
			sckLib.live.Store(c.output, c)
			if exclState.version != excludeVer {
				needReconcile = true
				reconcileIDs = append([]uint32(nil), exclState.ids...)
			}
			exclState.mu.Unlock()
		} else {
			sckLib.live.Store(c.output, c)
		}
		if needReconcile {
			var freshContent objc.ID
			var freshErr error
			if len(reconcileIDs) > 0 {
				freshContent, freshErr = shareableContentWithWindows(reconcileIDs)
			} else {
				freshContent, freshErr = shareableContent(true)
			}
			if freshErr == nil {
				startErr = c.updateFilter(freshContent, reconcileIDs)
				pool(func() { freshContent.Send(sckLib.sRelease) })
			} else if len(reconcileIDs) > 0 {
				startErr = freshErr
			}
		}
	}
	if startErr == nil {
		startErr = streamCall(c.stream, "startCaptureWithCompletionHandler:")
	}
	if startErr != nil {
		c.release()
		return nil, startErr
	}
	return c, nil
}

func (c *sckStream) makeConfig(w, h, fps int) objc.ID {
	sel := sckLib.sel
	cfg := objc.ID(objc.GetClass("SCStreamConfiguration")).Send(sckLib.sNew)
	cfg.Send(sel("setWidth:"), uintptr(w))
	cfg.Send(sel("setHeight:"), uintptr(h))
	cfg.Send(sel("setMinimumFrameInterval:"), cmTime{Value: 1, Timescale: int32(max(fps, 1)), Flags: 1})
	cfg.Send(sel("setPixelFormat:"), c.opts.PixelFormat)
	cfg.Send(sel("setShowsCursor:"), !c.opts.HideCursor)
	cfg.Send(sel("setQueueDepth:"), 5)
	if responds(cfg, "setScalesToFit:") {
		cfg.Send(sel("setScalesToFit:"), true)
	}
	if responds(cfg, "setPreservesAspectRatio:") {
		cfg.Send(sel("setPreservesAspectRatio:"), true)
	}
	if c.opts.SourceRect != nil && responds(cfg, "setSourceRect:") {
		cfg.Send(sel("setSourceRect:"), *c.opts.SourceRect)
	}
	if c.opts.ColorSpaceSRGB && responds(cfg, "setColorSpaceName:") {
		cfg.Send(sel("setColorSpaceName:"), nsString("kCGColorSpaceSRGB"))
	}
	if c.audioOn && responds(cfg, "setCapturesAudio:") {
		cfg.Send(sel("setCapturesAudio:"), true)
		cfg.Send(sel("setSampleRate:"), audio.SampleRate)
		cfg.Send(sel("setChannelCount:"), audio.Channels)
	} else {
		c.audioOn = false
	}
	return cfg
}

func (c *sckStream) Reconfigure(width, height, fps int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stopped.Load() || c.stream == 0 {
		return errors.New("capture stream stopped")
	}
	w, h := c.w, c.h
	if width >= 2 && height >= 2 {
		if c.srcW >= 2 && c.srcH >= 2 {
			w, h = FitCaptureSize(c.srcW, c.srcH, width, height)
		} else {
			w, h = width&^1, height&^1
		}
	}
	if fps <= 0 {
		fps = c.opts.FPS
	}
	if w == c.w && h == c.h && fps == c.opts.FPS {
		return nil
	}
	var cfg objc.ID
	pool(func() { cfg = c.makeConfig(w, h, fps) })
	defer pool(func() { cfg.Send(sckLib.sRelease) })

	ch := make(chan error, 1)
	block := objc.NewBlock(func(_ objc.Block, nserr objc.ID) { ch <- nsError(nserr) })
	defer block.Release()
	pool(func() {
		c.stream.Send(sckLib.sel("updateConfiguration:completionHandler:"), cfg, block)
	})
	select {
	case err := <-ch:
		if err != nil {
			return err
		}
		c.w, c.h, c.opts.FPS = w, h, fps
		return nil
	case <-time.After(5 * time.Second):
		return errors.New("SCStream updateConfiguration timed out")
	}
}

func streamCall(stream objc.ID, selName string) error {
	ch := make(chan error, 1)
	block := objc.NewBlock(func(_ objc.Block, nserr objc.ID) { ch <- nsError(nserr) })
	defer block.Release()
	pool(func() { stream.Send(sckLib.sel(selName), block) })
	select {
	case err := <-ch:
		return err
	case <-time.After(5 * time.Second):
		return fmt.Errorf("SCStream %s timed out", selName)
	}
}

func (c *sckStream) Stop() {
	if c.stopped.Swap(true) {
		return
	}
	if c.stream != 0 {
		_ = streamCall(c.stream, "stopCaptureWithCompletionHandler:")
	}
	c.release()
}

func (c *sckStream) release() {
	c.stopped.Store(true)
	c.mu.Lock()
	defer c.mu.Unlock()
	pool(func() {
		if c.stream != 0 {
			c.stream.Send(sckLib.sRelease)
			c.stream = 0
		}
		if c.output != 0 {
			sckLib.live.Delete(c.output)
			c.output.Send(sckLib.sRelease)
			c.output = 0
		}
	})
}

func onStop(self objc.ID, _ objc.SEL, _ objc.ID, nserr objc.ID) {
	v, ok := sckLib.live.Load(self)
	if !ok {
		return
	}
	c := v.(*sckStream)
	if c.stopped.Load() {
		return
	}
	if c.opts.OnStop != nil {
		go c.opts.OnStop(nsError(nserr))
	}
}

func onSample(self objc.ID, _ objc.SEL, _ objc.ID, sbuf uintptr, typ int) {
	if sbuf == 0 {
		return
	}
	v, ok := sckLib.live.Load(self)
	if !ok {
		return
	}
	c := v.(*sckStream)
	if c.stopped.Load() {
		return
	}
	switch typ {
	case outScreen:
		c.sampleAt.Store(time.Now().UnixNano())
		if c.opts.OnAlive != nil {
			c.opts.OnAlive()
		}
		c.handleVideo(sbuf)
	case outAudio:
		c.handleAudio(sbuf)
	}
}

func (c *sckStream) handleVideo(sbuf uintptr) {
	if c.opts.OnFrame == nil {
		return
	}
	if sckLib.kFrameStatus != 0 {
		if arr := sckLib.sbAttachments(sbuf, false); arr != 0 && sckLib.cfArrayCount(arr) > 0 {
			if d := sckLib.cfArrayAt(arr, 0); d != 0 {
				if n := sckLib.cfDictGet(d, sckLib.kFrameStatus); n != 0 {
					var st int64
					if sckLib.cfNumberGet(n, cfNumberSInt64, unsafe.Pointer(&st)) && st != frameComplete {
						return
					}
				}
			}
		}
	}
	pb := sckLib.sbImage(sbuf)
	if pb == 0 {
		return
	}
	sckLib.pbRetain(pb)
	f := newSCKFrame(pb)
	c.opts.OnFrame(f)
	f.Release()
}

func (c *sckStream) handleAudio(sbuf uintptr) {
	if c.opts.OnAudioPCM == nil {
		return
	}
	desc := sckLib.sbFormat(sbuf)
	if desc == 0 {
		return
	}
	ap := sckLib.audioASBD(desc)
	if ap == 0 {
		return
	}
	a := *(*asbd)(cptr(ap))
	if a.FormatID != fmtLPCM || a.FormatFlags&1 == 0 || a.BitsPerChannel != 32 || int(a.SampleRate) != audio.SampleRate {
		return
	}
	frames := int(sckLib.sbNumSamples(sbuf))
	if frames <= 0 {
		return
	}
	var abl abl2
	var need, bb uintptr
	if st := sckLib.sbAudioList(sbuf, &need, unsafe.Pointer(&abl), unsafe.Sizeof(abl), 0, 0, 1, &bb); st != 0 {
		return
	}
	if bb != 0 {
		defer sckLib.cfRelease(bb)
	}

	if cap(c.pcm) < frames*2 {
		c.pcm = make([]float32, frames*2)
	}
	pcm := c.pcm[:frames*2]
	plane := func(i int) []float32 {
		b := abl.B[i]
		n := int(b.Size) / 4
		if b.Data == 0 || n == 0 {
			return nil
		}
		return unsafe.Slice((*float32)(cptr(b.Data)), n)
	}
	if a.FormatFlags&nonInterleaved != 0 {
		l := plane(0)
		r := l
		if abl.Number > 1 {
			r = plane(1)
		}
		if len(l) < frames || len(r) < frames {
			return
		}
		for i := 0; i < frames; i++ {
			pcm[2*i], pcm[2*i+1] = l[i], r[i]
		}
	} else {
		in := plane(0)
		ch := int(a.ChannelsPerFrame)
		if ch < 1 || len(in) < frames*ch {
			return
		}
		for i := 0; i < frames; i++ {
			l := in[i*ch]
			r := l
			if ch > 1 {
				r = in[i*ch+1]
			}
			pcm[2*i], pcm[2*i+1] = l, r
		}
	}
	c.opts.OnAudioPCM(pcm)
}
