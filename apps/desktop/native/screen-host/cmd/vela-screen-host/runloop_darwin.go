//go:build darwin

package main

import (
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

var mainLoopLib struct {
	once        sync.Once
	err         error
	cgMain      func() uint32
	cfMainLoop  func() uintptr
	cfRun       func()
	cfStop      func(loop uintptr)
	cfWakeUp    func(loop uintptr)
	keepAliveCl objc.Class
}

func loadMainLoop() error {
	mainLoopLib.once.Do(func() {
		v := &mainLoopLib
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
		cg := open(fw("CoreGraphics"))
		cf := open(fw("CoreFoundation"))
		open(fw("AppKit"))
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
		reg(&v.cgMain, cg, "CGMainDisplayID")
		reg(&v.cfMainLoop, cf, "CFRunLoopGetMain")
		reg(&v.cfRun, cf, "CFRunLoopRun")
		reg(&v.cfStop, cf, "CFRunLoopStop")
		reg(&v.cfWakeUp, cf, "CFRunLoopWakeUp")
		if v.err != nil {
			return
		}
		_ = v.cgMain()
		v.keepAliveCl, v.err = objc.RegisterClass("VelaHostRunLoopKeepAlive", objc.GetClass("NSObject"), nil, nil, []objc.MethodDef{
			{
				Cmd: objc.RegisterName("tick:"),
				Fn:  func(_ objc.ID, _ objc.SEL, _ objc.ID) {},
			},
		})
	})
	return mainLoopLib.err
}

// runWithMainLoop pumps the macOS main CFRunLoop with a `.prohibited`
// NSApplication (zero Dock icon, zero menu bar, zero focus steal) on M0 while
// running work on a worker goroutine. This ensures CoreGraphics/SkyLight and
// ScreenCaptureKit display-table reconfiguration notifications (e.g. newly
// created CGVirtualDisplay from `--virtual-display-helper`) propagate
// immediately instead of stalling on a cached launch-time display table.
func runWithMainLoop(work func() error) error {
	return runWithMainLoopWithLoader(loadMainLoop, work)
}

func runWithMainLoopWithLoader(load func() error, work func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if err := load(); err != nil {
		return fmt.Errorf("initialize macOS main run loop: %w", err)
	}
	mainLoop := mainLoopLib.cfMainLoop()
	if mainLoop == 0 {
		return fmt.Errorf("initialize macOS main run loop: CFRunLoopGetMain returned nil")
	}

	sel := objc.RegisterName
	pool := objc.ID(objc.GetClass("NSAutoreleasePool")).Send(sel("new"))
	defer pool.Send(sel("drain"))

	// NSApplicationActivationPolicyProhibited (2): background daemon with zero UI chrome.
	if nsAppClass := objc.GetClass("NSApplication"); nsAppClass != 0 {
		nsApp := objc.ID(nsAppClass).Send(sel("sharedApplication"))
		if nsApp != 0 {
			nsApp.Send(sel("setActivationPolicy:"), int64(2))
		}
	}

	// Keep the main CFRunLoop alive at 0% CPU until work() finishes and calls CFRunLoopStop.
	target := objc.ID(mainLoopLib.keepAliveCl).Send(sel("new"))
	defer target.Send(sel("release"))
	timer := objc.ID(objc.GetClass("NSTimer")).Send(
		sel("scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:"),
		float64(60.0), target, sel("tick:"), objc.ID(0), true,
	)
	if timer == 0 {
		return fmt.Errorf("initialize macOS main run loop: failed to schedule keepalive timer")
	}
	defer timer.Send(sel("invalidate"))

	var workErr error
	var done atomic.Bool
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		workErr = work()
		done.Store(true)
		mainLoopLib.cfStop(mainLoop)
		mainLoopLib.cfWakeUp(mainLoop)
	}()

	// Guard against work() finishing before CFRunLoopRun() enters its wait loop.
	for !done.Load() {
		mainLoopLib.cfRun()
	}
	<-doneCh
	return workErr
}
