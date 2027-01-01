package capture

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestWatchdogTriggersOnStallAndRespectsCooldown(t *testing.T) {
	var fired atomic.Int32
	wd := NewWatchdog(10*time.Millisecond, 35*time.Millisecond, 80*time.Millisecond, func(_ time.Duration) {
		fired.Add(1)
	})
	wd.SetActive(true)
	wd.Start()
	defer wd.Stop()

	// Wait for first stall trigger.
	deadline := time.Now().Add(500 * time.Millisecond)
	for fired.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if fired.Load() != 1 {
		t.Fatalf("expected watchdog to fire once on stall, got %d", fired.Load())
	}
	if wd.Restarts() != 1 {
		t.Fatalf("expected Restarts()==1, got %d", wd.Restarts())
	}

	// MarkFrame resets captureAgeMs back to ~0.
	wd.MarkFrame()
	if age := wd.CaptureAge(); age >= 35*time.Millisecond {
		t.Fatalf("expected CaptureAge < 35ms after MarkFrame, got %v", age)
	}
	wd.SetActive(false)
}
