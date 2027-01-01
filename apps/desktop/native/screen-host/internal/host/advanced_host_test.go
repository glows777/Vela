package host

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

type mockVDisplay struct {
	mu           sync.Mutex
	active       *vdisplay.Info
	enableCalls  []vdisplay.Request
	disableCalls int
	enableErr    error
	nextID       uint32
}

func (m *mockVDisplay) Enable(_ context.Context, req vdisplay.Request) (vdisplay.Info, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enableCalls = append(m.enableCalls, req)
	if m.enableErr != nil {
		return vdisplay.Info{}, m.enableErr
	}
	if m.nextID == 0 {
		m.nextID = 42
	}
	w, h, s := vdisplay.ComputeSize(float64(req.Width), float64(req.Height), req.Scale)
	info := vdisplay.Info{
		DisplayID: m.nextID,
		Slot:      0,
		Serial:    vdisplay.SlotSerial(0),
		Name:      vdisplay.SlotName(0),
		X:         -float64(w),
		Y:         0,
		Width:     float64(w),
		Height:    float64(h),
		Scale:     s,
	}
	m.active = &info
	return info, nil
}

func (m *mockVDisplay) Disable() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.disableCalls++
	m.active = nil
	return nil
}

func (m *mockVDisplay) Active() (vdisplay.Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active == nil {
		return vdisplay.Info{}, false
	}
	return *m.active, true
}

type mockPrivacy struct {
	mu             sync.Mutex
	status         ipc.PrivacyStatus
	enableCalls    int
	disableCalls   int
	heartbeatCalls atomic.Int32
	lockCalls      int
	failProof      bool
}

func newMockPrivacy() *mockPrivacy {
	return &mockPrivacy{
		status: ipc.PrivacyStatus{State: "off", Supported: true, TTLMs: 8000},
	}
}

func (m *mockPrivacy) Enable(_ context.Context) ipc.PrivacyStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enableCalls++
	if m.failProof {
		m.status = ipc.PrivacyStatus{
			State:     "unsupported",
			Supported: false,
			TTLMs:     8000,
			Reason:    "checkerboard_leaked_into_capture:16/16",
		}
		return m.status
	}
	m.status = ipc.PrivacyStatus{State: "on", Supported: true, TTLMs: 8000}
	return m.status
}

func (m *mockPrivacy) Heartbeat() bool {
	m.mu.Lock()
	on := m.status.State == "on"
	m.mu.Unlock()
	if on {
		m.heartbeatCalls.Add(1)
	}
	return on
}

func (m *mockPrivacy) Disable(reason string) ipc.PrivacyStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.disableCalls++
	if m.status.State != "unsupported" {
		m.status = ipc.PrivacyStatus{State: "off", Supported: true, TTLMs: 8000, Reason: reason}
	}
	return m.status
}

func (m *mockPrivacy) OnHostLocked() (bool, ipc.PrivacyStatus) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lockCalls++
	wasOn := m.status.State == "on" || m.status.State == "proving"
	if wasOn {
		m.status = ipc.PrivacyStatus{State: "off", Supported: true, TTLMs: 8000, Reason: "screen_locked"}
	}
	return wasOn, m.status
}

func (m *mockPrivacy) Status() ipc.PrivacyStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func TestHostPhoneDisplaySnapshotEvacuateRestoreAndCleanup(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	vd := &mockVDisplay{}
	priv := newMockPrivacy()
	vdSup := true

	h := New(hostConn, Config{
		Token:                 "tok-s4-vd",
		Backend:               fb,
		Controller:            mc,
		VirtualDisplay:        vd,
		VirtualDisplaySupport: &vdSup,
		PrivacyCurtain:        priv,
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      10 * time.Second,
	})

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- h.Run(ctx) }()

	rd := ipc.NewReader(clientConn)
	wr := ipc.NewWriter(clientConn)

	// Consume hello + initial status.
	if _, err := rd.ReadFrame(); err != nil {
		t.Fatalf("read hello: %v", err)
	}
	waitStatus := func(match func(ipc.StatusMessage) bool) ipc.StatusMessage {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			_ = clientConn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
			f, err := rd.ReadFrame()
			if err != nil {
				continue
			}
			if f.Kind != ipc.FrameKindJSON {
				continue
			}
			var env struct {
				Type    string          `json:"type"`
				Message json.RawMessage `json:"message"`
			}
			if json.Unmarshal(f.Payload, &env) != nil || env.Type != "msg" {
				continue
			}
			var probe ipc.ViewerTypeProbe
			if json.Unmarshal(env.Message, &probe) != nil || probe.Type != "status" {
				continue
			}
			var st ipc.StatusMessage
			if json.Unmarshal(env.Message, &st) == nil && match(st) {
				return st
			}
		}
		t.Fatalf("timed out waiting for matching status message")
		return ipc.StatusMessage{}
	}

	initSt := waitStatus(func(st ipc.StatusMessage) bool { return !st.PhoneDisplay.Active })
	if !initSt.PhoneDisplay.Supported {
		t.Fatalf("expected phoneDisplay.supported == true")
	}

	// Enable phone display (393x852 @ 2x -> 786x1704 displayId=42).
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":true,"width":393,"height":852,"scale":2}`),
	})

	activeSt := waitStatus(func(st ipc.StatusMessage) bool {
		return st.PhoneDisplay.Active && st.PhoneDisplay.DisplayID == 42
	})
	if activeSt.Mode != "phone" || activeSt.DisplayID != 42 || activeSt.PhoneDisplay.Width != 786 || activeSt.PhoneDisplay.Height != 1704 {
		t.Fatalf("unexpected active phone status: %+v", activeSt)
	}
	foundVirtual := false
	for _, d := range activeSt.Displays {
		if d.ID == 42 && d.Virtual {
			foundVirtual = true
		}
	}
	if !foundVirtual {
		t.Fatalf("expected displays[] to list virtual display 42, got %+v", activeSt.Displays)
	}

	// Simulate window 101 moved onto virtual display (-786, 25, 786x1679).
	mc.mu.Lock()
	origBounds := mc.windows[0].Bounds
	mc.windows[0].Bounds = ipc.Rect{X: -786, Y: 25, Width: 786, Height: 1679}
	mc.mu.Unlock()

	// Disable phone display -> window 101 evacuated back to original bounds BEFORE destroy!
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":false}`),
	})
	offSt := waitStatus(func(st ipc.StatusMessage) bool {
		return !st.PhoneDisplay.Active && st.Mode == "display" && st.DisplayID == 1
	})
	if offSt.PhoneDisplay.Active {
		t.Fatalf("expected phoneDisplay.active == false")
	}

	mc.mu.Lock()
	restoredBounds := mc.windows[0].Bounds
	movedCount := len(mc.movedWindows)
	mc.mu.Unlock()
	if movedCount == 0 || restoredBounds != origBounds {
		t.Fatalf("expected window 101 restored to %+v, got %+v (moves=%d)", origBounds, restoredBounds, movedCount)
	}

	// Re-enable and then shut down Host -> verifies Host.Close() disables virtual display with 0 residue.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":true,"width":393,"height":852,"scale":2}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.PhoneDisplay.Active })

	cancel()
	<-runDone

	vd.mu.Lock()
	disables := vd.disableCalls
	stillActive := vd.active != nil
	vd.mu.Unlock()
	if disables < 2 || stillActive {
		t.Fatalf("expected Host.Close() to disable active virtual display, disables=%d stillActive=%v", disables, stillActive)
	}
}

func TestHostPrivacyScreenProofHeartbeatLockAndFailure(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	vd := &mockVDisplay{enableErr: errors.New("not used")}
	priv := newMockPrivacy()
	vdSup := true

	h := New(hostConn, Config{
		Token:                 "tok-s4-priv",
		Backend:               fb,
		Controller:            mc,
		VirtualDisplay:        vd,
		VirtualDisplaySupport: &vdSup,
		PrivacyCurtain:        priv,
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      40 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- h.Run(ctx) }()

	rd := ipc.NewReader(clientConn)
	wr := ipc.NewWriter(clientConn)
	_, _ = rd.ReadFrame() // hello

	waitStatus := func(match func(ipc.StatusMessage) bool) ipc.StatusMessage {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			_ = clientConn.SetReadDeadline(time.Now().Add(400 * time.Millisecond))
			f, err := rd.ReadFrame()
			if err != nil || f.Kind != ipc.FrameKindJSON {
				continue
			}
			var env struct {
				Type    string          `json:"type"`
				Message json.RawMessage `json:"message"`
			}
			if json.Unmarshal(f.Payload, &env) != nil || env.Type != "msg" {
				continue
			}
			var probe ipc.ViewerTypeProbe
			if json.Unmarshal(env.Message, &probe) != nil || probe.Type != "status" {
				continue
			}
			var st ipc.StatusMessage
			if json.Unmarshal(env.Message, &st) == nil && match(st) {
				return st
			}
		}
		t.Fatalf("timed out waiting for status")
		return ipc.StatusMessage{}
	}

	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.PrivacyScreen.State == "off" })

	// Enable privacy screen -> status transitions to 'on'.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"privacy_screen","on":true}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.PrivacyScreen.State == "on" })

	// Send supervisor renew-only heartbeat via CommandMeta AND via top-level envelope.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "supervisor",
		Message:  json.RawMessage(`{"type":"privacy_screen","on":true}`),
		Meta:     &ipc.CommandMeta{PrivacyHeartbeat: true},
	})
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "privacy_heartbeat"})

	deadline := time.Now().Add(2 * time.Second)
	for priv.heartbeatCalls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if priv.heartbeatCalls.Load() < 2 {
		t.Fatalf("expected >= 2 privacy heartbeats delivered, got %d", priv.heartbeatCalls.Load())
	}

	// Lock screen immediately lowers privacy curtain (and unlock does NOT auto-raise).
	mc.mu.Lock()
	mc.locked = true
	mc.mu.Unlock()
	lockedSt := waitStatus(func(st ipc.StatusMessage) bool {
		return st.Locked && st.PrivacyScreen.State == "off" && st.PrivacyScreen.Reason == "screen_locked"
	})
	if !lockedSt.Locked {
		t.Fatalf("expected locked status")
	}

	// Stale heartbeat arriving while lowered MUST NOT re-raise curtain.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "supervisor",
		Message:  json.RawMessage(`{"type":"privacy_screen","on":true}`),
		Meta:     &ipc.CommandMeta{PrivacyHeartbeat: true},
	})
	time.Sleep(50 * time.Millisecond)
	if priv.Status().State != "off" {
		t.Fatalf("stale heartbeat MUST NEVER raise a lowered curtain, got %+v", priv.Status())
	}

	// Unlock -> privacy screen stays off until viewer explicitly re-requests.
	mc.mu.Lock()
	mc.locked = false
	mc.mu.Unlock()
	unlockedSt := waitStatus(func(st ipc.StatusMessage) bool { return !st.Locked })
	if unlockedSt.PrivacyScreen.State != "off" {
		t.Fatalf("unlock must not auto-raise privacy curtain, got %+v", unlockedSt.PrivacyScreen)
	}

	// Proof failure degrades honestly to unsupported.
	priv.mu.Lock()
	priv.failProof = true
	priv.mu.Unlock()
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"privacy_screen","on":true}`),
	})
	unspSt := waitStatus(func(st ipc.StatusMessage) bool {
		return st.PrivacyScreen.State == "unsupported" && !st.PrivacyScreen.Supported
	})
	if unspSt.PrivacyScreen.Reason == "" {
		t.Fatalf("expected non-empty unsupported reason")
	}

	cancel()
	<-runDone
	_ = capture.GetExcludedWindows()
}

func TestHostCloseWindowFallsBackToPhoneDisplayAndLockEvacuatesBeforeLocking(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	vd := &mockVDisplay{}
	priv := newMockPrivacy()
	vdSup := true

	h := New(hostConn, Config{
		Token:                 "tok-s4-hardening",
		Backend:               fb,
		Controller:            mc,
		VirtualDisplay:        vd,
		VirtualDisplaySupport: &vdSup,
		PrivacyCurtain:        priv,
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      10 * time.Second,
	})

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- h.Run(ctx) }()

	rd := ipc.NewReader(clientConn)
	wr := ipc.NewWriter(clientConn)
	_, _ = rd.ReadFrame() // hello

	waitStatus := func(match func(ipc.StatusMessage) bool) ipc.StatusMessage {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			_ = clientConn.SetReadDeadline(time.Now().Add(400 * time.Millisecond))
			f, err := rd.ReadFrame()
			if err != nil || f.Kind != ipc.FrameKindJSON {
				continue
			}
			var env struct {
				Type    string          `json:"type"`
				Message json.RawMessage `json:"message"`
			}
			if json.Unmarshal(f.Payload, &env) != nil || env.Type != "msg" {
				continue
			}
			var probe ipc.ViewerTypeProbe
			if json.Unmarshal(env.Message, &probe) != nil || probe.Type != "status" {
				continue
			}
			var st ipc.StatusMessage
			if json.Unmarshal(env.Message, &st) == nil && match(st) {
				return st
			}
		}
		t.Fatalf("timed out waiting for status")
		return ipc.StatusMessage{}
	}

	_ = waitStatus(func(st ipc.StatusMessage) bool { return !st.PhoneDisplay.Active })

	// 1. Enable phone display (displayId=42), select window 101, then close window 101 ->
	//    must fall back to active phone display (mode="phone", displayId=42), NOT main display 1.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":true,"width":393,"height":852,"scale":2}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.PhoneDisplay.Active && st.DisplayID == 42 })

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"select_window","windowId":101}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.Mode == "window" })

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"close_window","windowId":101}`),
	})
	fallbackSt := waitStatus(func(st ipc.StatusMessage) bool { return st.Mode == "phone" && st.DisplayID == 42 })
	if fallbackSt.Mode != "phone" || fallbackSt.DisplayID != 42 {
		t.Fatalf("expected close_window fallback to active phone display 42, got %+v", fallbackSt)
	}

	// 2. Move a window onto the virtual display and send `lock` -> must evacuate window
	//    and tear down virtual display BEFORE LockNow locks macOS.
	mc.mu.Lock()
	origBounds := mc.windows[0].Bounds
	mc.windows[0].Bounds = ipc.Rect{X: -786, Y: 25, Width: 786, Height: 1679}
	mc.windows[0].DisplayID = 42
	mc.mu.Unlock()

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "supervisor",
		Message:  json.RawMessage(`{"type":"lock"}`),
	})
	lockedSt := waitStatus(func(st ipc.StatusMessage) bool { return st.Locked && !st.PhoneDisplay.Active })
	if !lockedSt.Locked || lockedSt.PhoneDisplay.Active {
		t.Fatalf("expected locked with phone display disabled, got %+v", lockedSt)
	}

	mc.mu.Lock()
	restored := mc.windows[0].Bounds
	locks := mc.lockNowCalls
	mc.mu.Unlock()
	if locks < 1 || restored != origBounds {
		t.Fatalf("expected window evacuated to %+v before LockNow (locks=%d), got %+v", origBounds, locks, restored)
	}

	// Close clientConn alongside cancel() so any in-flight lock-frame write on the unbuffered net.Pipe unblocks immediately.
	cancel()
	_ = clientConn.Close()
	<-runDone
}
