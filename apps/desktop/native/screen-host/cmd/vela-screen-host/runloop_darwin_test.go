//go:build darwin

package main

import (
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRunWithMainLoopSurfacesInitError(t *testing.T) {
	sentinel := errors.New("dlopen AppKit failed")
	workCalled := false
	err := runWithMainLoopWithLoader(
		func() error { return sentinel },
		func() error {
			workCalled = true
			return nil
		},
	)
	if workCalled {
		t.Fatal("work must not execute silently when main run loop initialization fails")
	}
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected wrapped sentinel error, got %v", err)
	}
	if !strings.Contains(err.Error(), "initialize macOS main run loop") {
		t.Fatalf("expected contextual error message, got %q", err.Error())
	}
}

func TestRunPumpLoopFastExitBeforeFirstPumpDoesNotDeadlock(t *testing.T) {
	// Simulate CFRunLoopStop being a silent no-op when called before the first
	// CFRunLoopRunInMode enters its wait: bounded runOnce still exits promptly.
	var inPump atomic.Bool
	stopWake := make(chan struct{}, 1)
	workDone := make(chan struct{})
	wantErr := errors.New("early disconnect")

	resultCh := make(chan error, 1)
	go func() {
		resultCh <- runPumpLoop(mainLoopPump{
			runOnce: func() {
				// Force worst-case race: let work() finish & call stop() BEFORE
				// inPump transitions to true (so stop() is a silent no-op).
				<-workDone
				inPump.Store(true)
				defer inPump.Store(false)
				select {
				case <-stopWake:
				case <-time.After(15 * time.Millisecond):
				}
			},
			stop: func() {
				if inPump.Load() {
					select {
					case stopWake <- struct{}{}:
					default:
					}
				}
			},
		}, func() error {
			defer close(workDone)
			return wantErr
		})
	}()

	select {
	case err := <-resultCh:
		if !errors.Is(err, wantErr) {
			t.Fatalf("expected %v, got %v", wantErr, err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("runPumpLoop deadlocked when work() exited before the first runOnce entered")
	}

	// Verify real CoreFoundation symbols (CFRunLoopRunInMode + kCFRunLoopDefaultMode) resolve on macOS.
	if err := loadMainLoop(); err != nil {
		t.Fatalf("loadMainLoop failed on darwin: %v", err)
	}
	if mainLoopLib.cfRunInMode == nil || mainLoopLib.defaultMode == 0 {
		t.Fatalf("expected cfRunInMode and defaultMode to be initialized, got fn=%v mode=%#x", mainLoopLib.cfRunInMode != nil, mainLoopLib.defaultMode)
	}
}
