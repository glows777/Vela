package capture

import (
	"sync"
	"sync/atomic"
	"time"
)

// Watchdog monitors captureAgeMs and triggers a stream/encoder rebuild when
// frames stall past StallAfter while active.
type Watchdog struct {
	checkEvery  time.Duration
	stallAfter  time.Duration
	cooldown    time.Duration
	nowFn       func() time.Time
	lastFrameNs atomic.Int64
	restarts    atomic.Int64
	active      atomic.Bool

	mu        sync.Mutex
	lastReset time.Time
	stopCh    chan struct{}
	doneCh    chan struct{}
	onStall   func(age time.Duration)
}

// NewWatchdog constructs a capture stall watchdog.
func NewWatchdog(checkEvery, stallAfter, cooldown time.Duration, onStall func(age time.Duration)) *Watchdog {
	if checkEvery <= 0 {
		checkEvery = 1 * time.Second
	}
	if stallAfter <= 0 {
		stallAfter = 4 * time.Second
	}
	if cooldown <= 0 {
		cooldown = 5 * time.Second
	}
	w := &Watchdog{
		checkEvery: checkEvery,
		stallAfter: stallAfter,
		cooldown:   cooldown,
		nowFn:      time.Now,
		onStall:    onStall,
	}
	w.MarkFrame()
	return w
}

// MarkFrame records that a live capture frame just arrived.
func (w *Watchdog) MarkFrame() {
	w.lastFrameNs.Store(w.nowFn().UnixNano())
}

// SetActive toggles whether stall triggers should fire (e.g. only when capture is running).
func (w *Watchdog) SetActive(active bool) {
	if active {
		w.MarkFrame()
	}
	w.active.Store(active)
}

// CaptureAge returns the duration since the last observed frame.
func (w *Watchdog) CaptureAge() time.Duration {
	ns := w.lastFrameNs.Load()
	if ns == 0 {
		return 0
	}
	age := w.nowFn().Sub(time.Unix(0, ns))
	if age < 0 {
		return 0
	}
	return age
}

// Restarts returns the total number of stall-triggered rebuilds.
func (w *Watchdog) Restarts() int64 {
	return w.restarts.Load()
}

// Start begins periodic stall monitoring until Stop is called.
func (w *Watchdog) Start() {
	w.mu.Lock()
	if w.stopCh != nil {
		w.mu.Unlock()
		return
	}
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	w.stopCh = stopCh
	w.doneCh = doneCh
	w.mu.Unlock()

	go func() {
		defer close(doneCh)
		tick := time.NewTicker(w.checkEvery)
		defer tick.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-tick.C:
				if !w.active.Load() {
					continue
				}
				age := w.CaptureAge()
				if age < w.stallAfter {
					continue
				}
				now := w.nowFn()
				w.mu.Lock()
				if !w.lastReset.IsZero() && now.Sub(w.lastReset) < w.cooldown {
					w.mu.Unlock()
					continue
				}
				w.lastReset = now
				w.mu.Unlock()
				w.restarts.Add(1)
				if w.onStall != nil {
					w.onStall(age)
				}
			}
		}
	}()
}

// Stop terminates the watchdog loop and waits for it to exit cleanly.
func (w *Watchdog) Stop() {
	w.mu.Lock()
	stopCh := w.stopCh
	doneCh := w.doneCh
	w.stopCh = nil
	w.doneCh = nil
	w.mu.Unlock()
	if stopCh != nil {
		close(stopCh)
		<-doneCh
	}
}
