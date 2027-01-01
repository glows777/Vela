package privacy

import (
	"sync"
	"time"
)

// EscHoldFSM tracks physical Mac user Escape key holds (default 1.5s) to force
// local privacy curtain teardown while strictly ignoring remote-injected Esc
// events stamped with SyntheticEventSentinel (0x56454C415343524E).
type EscHoldFSM struct {
	mu              sync.Mutex
	holdDuration    time.Duration
	downSince       time.Time
	degradedPolling bool
}

// NewEscHoldFSM constructs a new physical Esc hold tracker.
func NewEscHoldFSM(holdDuration time.Duration) *EscHoldFSM {
	if holdDuration <= 0 {
		holdDuration = DefaultEscHold
	}
	return &EscHoldFSM{holdDuration: holdDuration}
}

// OnKeyEvent processes a listen-only CGEventTap keyDown/keyUp event.
// Returns true once the physical Esc key has been held continuously for holdDuration.
func (f *EscHoldFSM) OnKeyEvent(keycode int64, isDown, isRepeat bool, userData int64, now time.Time) bool {
	if keycode != EscKeyCode {
		return false
	}
	// Strictly ignore remote-injected synthetic Esc events (never trigger OR reset).
	if userData == SyntheticEventSentinel {
		return false
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	f.degradedPolling = false

	if !isDown {
		f.downSince = time.Time{}
		return false
	}
	if f.downSince.IsZero() {
		f.downSince = now
	}
	_ = isRepeat
	return now.Sub(f.downSince) >= f.holdDuration
}

// OnPollState updates the FSM in degraded polling mode (used when Input Monitoring /
// Accessibility permission is unavailable or Secure Event Input is active).
// Returns true once Esc has been observed down continuously for holdDuration.
func (f *EscHoldFSM) OnPollState(isPressed bool, now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.degradedPolling = true
	if !isPressed {
		f.downSince = time.Time{}
		return false
	}
	if f.downSince.IsZero() {
		f.downSince = now
	}
	return now.Sub(f.downSince) >= f.holdDuration
}

// IsHeld reports whether Esc has been held continuously for at least holdDuration at now.
func (f *EscHoldFSM) IsHeld(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.downSince.IsZero() && now.Sub(f.downSince) >= f.holdDuration
}

// DegradedPolling reports whether the FSM is currently operating via polling fallback.
func (f *EscHoldFSM) DegradedPolling() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.degradedPolling
}

// OnExitPolling transitions cleanly from degraded polling (e.g. Secure Event Input
// password dialog) back to the listen-only event tap. If the Esc key is no longer
// physically pressed, any polled downSince timestamp is cleared so a brief Esc that
// dismissed the dialog cannot trigger a ghost local_escape 1.5s later.
func (f *EscHoldFSM) OnExitPolling(liveKeyPressed bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.degradedPolling {
		return
	}
	f.degradedPolling = false
	if !liveKeyPressed {
		f.downSince = time.Time{}
	}
}

// Reset clears any in-progress hold state.
func (f *EscHoldFSM) Reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.downSince = time.Time{}
}
