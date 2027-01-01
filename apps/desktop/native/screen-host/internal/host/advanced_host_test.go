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
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/encoder"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/rtc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
	"github.com/pion/webrtc/v4"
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

	// Capture window 101's pre-phone bounds BEFORE enabling Fit to Phone.
	mc.mu.Lock()
	origBounds := mc.windows[0].Bounds
	mc.mu.Unlock()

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

	// Auto-bringFront must have moved the foreground window 101 onto the new virtual display.
	mc.mu.Lock()
	broughtBounds := mc.windows[0].Bounds
	mc.mu.Unlock()
	wantPhoneFill := ipc.Rect{X: -786, Y: 25, Width: 786, Height: 1679}
	if broughtBounds != wantPhoneFill {
		t.Fatalf("expected bringFront to move window 101 to %+v, got %+v", wantPhoneFill, broughtBounds)
	}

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

func TestHostPhoneDisplayCaptureFailureRollsBackCleanly(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{missingDisplay: 42}
	mc := newMockController()
	vd := &mockVDisplay{}
	vdSup := true

	h := New(hostConn, Config{
		Token:                 "tok-vd-rollback",
		Backend:               fb,
		Controller:            mc,
		VirtualDisplay:        vd,
		VirtualDisplaySupport: &vdSup,
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      10 * time.Second,
		WindowsPollInterval:   10 * time.Second,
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
			var st ipc.StatusMessage
			if json.Unmarshal(env.Message, &st) == nil && st.Type == "status" && match(st) {
				return st
			}
		}
		t.Fatalf("timed out waiting for rollback status")
		return ipc.StatusMessage{}
	}

	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.Mode == "display" })

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":true,"width":393,"height":852,"scale":2}`),
	})

	rolledBack := waitStatus(func(st ipc.StatusMessage) bool {
		return !st.PhoneDisplay.Active && st.PhoneDisplay.Error != "" && st.Mode == "display" && st.DisplayID == 1
	})
	if rolledBack.Error != "" {
		t.Fatalf("expected physical capture recovery to clear host error, got %q", rolledBack.Error)
	}
	vd.mu.Lock()
	disables := vd.disableCalls
	active := vd.active
	vd.mu.Unlock()
	if disables < 1 || active != nil {
		t.Fatalf("expected virtual display cleanly disabled on capture failure, disables=%d active=%v", disables, active)
	}

	cancel()
	_ = clientConn.Close()
	<-runDone
}

func TestHostFocusWindowMovesOntoPhoneDisplayAndRestores(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	mc.mu.Lock()
	orig202 := mc.windows[1].Bounds
	win202ID := mc.windows[1].ID
	mc.mu.Unlock()
	if win202ID != 202 {
		t.Fatalf("expected mock controller window[1] to be 202, got %d", win202ID)
	}

	vd := &mockVDisplay{}
	vdSup := true
	h := New(hostConn, Config{
		Token:                 "tok-focus-moveonto",
		Backend:               fb,
		Controller:            mc,
		VirtualDisplay:        vd,
		VirtualDisplaySupport: &vdSup,
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      10 * time.Second,
		WindowsPollInterval:   10 * time.Second,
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
			var st ipc.StatusMessage
			if json.Unmarshal(env.Message, &st) == nil && st.Type == "status" && match(st) {
				return st
			}
		}
		t.Fatalf("timed out waiting for status")
		return ipc.StatusMessage{}
	}

	_ = waitStatus(func(st ipc.StatusMessage) bool { return !st.PhoneDisplay.Active })
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":true,"width":393,"height":852,"scale":2}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return st.PhoneDisplay.Active && st.DisplayID == 42 })

	// Focusing window 202 (currently on main display) while Fit to Phone is active must move it onto virtual display.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"focus_window","windowId":202}`),
	})
	wantFill := ipc.Rect{X: -786, Y: 25, Width: 786, Height: 1679}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mc.mu.Lock()
		b := mc.windows[1].Bounds
		mc.mu.Unlock()
		if b == wantFill {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	mc.mu.Lock()
	moved202 := mc.windows[1].Bounds
	mc.mu.Unlock()
	if moved202 != wantFill {
		t.Fatalf("expected focus_window during Fit to Phone to move window 202 to %+v, got %+v", wantFill, moved202)
	}

	// Disabling Fit to Phone restores window 202 back to its original main-display position.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v1",
		Message:  json.RawMessage(`{"type":"phone_display","enabled":false}`),
	})
	_ = waitStatus(func(st ipc.StatusMessage) bool { return !st.PhoneDisplay.Active })
	mc.mu.Lock()
	restored202 := mc.windows[1].Bounds
	mc.mu.Unlock()
	if restored202 != orig202 {
		t.Fatalf("expected window 202 restored to %+v after disabling Fit to Phone, got %+v", orig202, restored202)
	}

	cancel()
	_ = clientConn.Close()
	<-runDone
}

func TestHostRestartCaptureSerializesAndDiscardsStaleStart(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var firstStream *fakeStream
	var secondStream *fakeStream
	var startCalls atomic.Int32

	fb := &fakeBackend{}
	fb.startHook = func(opts capture.Options) (capture.Stream, error) {
		n := startCalls.Add(1)
		st := &fakeStream{w: 1280, h: 720, audio: opts.Audio, onStop: opts.OnStop}
		if n == 1 {
			firstStream = st
			firstStarted <- struct{}{}
			<-releaseFirst
		} else {
			secondStream = st
		}
		return st, nil
	}

	h := New(hostConn, Config{Token: "tok-serial", Backend: fb})
	h.mu.Lock()
	h.hasScreenPerm = true
	h.displayID = 1
	h.mu.Unlock()

	err1Ch := make(chan error, 1)
	go func() {
		err1Ch <- h.restartCaptureLocked(false)
	}()
	<-firstStarted

	// While start #1 is blocked inside StartCapture, switch target display to 2 and bump generation.
	h.mu.Lock()
	h.displayID = 2
	h.recomputeTargetSizeForCurrentSourceLocked()
	h.mu.Unlock()

	err2Ch := make(chan error, 1)
	go func() {
		err2Ch <- h.restartCaptureLocked(true)
	}()

	// Release start #1 -> must detect stale captureGen, immediately Stop() firstStream, and NOT commit it.
	close(releaseFirst)
	if err1 := <-err1Ch; !errors.Is(err1, errCaptureSuperseded) {
		t.Fatalf("expected stale start to return errCaptureSuperseded, got %v", err1)
	}
	if err2 := <-err2Ch; err2 != nil {
		t.Fatalf("expected newer start to succeed, got %v", err2)
	}
	if firstStream == nil || firstStream.stopped.Load() != 1 {
		t.Fatalf("expected superseded stream to be stopped immediately (0 leak), stopped=%v", firstStream)
	}
	h.mu.Lock()
	cur := h.stream
	h.mu.Unlock()
	if cur != secondStream {
		t.Fatalf("expected active stream to be secondStream, got %v", cur)
	}
	h.Close()
}

type refCountFrame struct {
	w, h     int
	refs     atomic.Int32
	retains  atomic.Int32
	releases atomic.Int32
}

func newRefCountFrame(w, h int) *refCountFrame {
	f := &refCountFrame{w: w, h: h}
	f.refs.Store(1)
	return f
}
func (f *refCountFrame) PixelBuffer() uintptr { return 42 }
func (f *refCountFrame) Size() (int, int)     { return f.w, f.h }
func (f *refCountFrame) EncodeJPEG(_ int, _ int) ([]byte, int, int, error) {
	return minimalJPEG, f.w, f.h, nil
}
func (f *refCountFrame) Retain()  { f.refs.Add(1); f.retains.Add(1) }
func (f *refCountFrame) Release() { f.refs.Add(-1); f.releases.Add(1) }

type idrRecordingEncoder struct {
	mu       sync.Mutex
	keyFlags []bool
	closed   atomic.Int32
}

func (e *idrRecordingEncoder) EncodePixelBuffer(_ uintptr, _ time.Duration, forceKey bool) error {
	e.mu.Lock()
	e.keyFlags = append(e.keyFlags, forceKey)
	e.mu.Unlock()
	return nil
}
func (e *idrRecordingEncoder) SetBitrate(_ int)   {}
func (e *idrRecordingEncoder) SetFrameRate(_ int) {}
func (e *idrRecordingEncoder) Flush()             {}
func (e *idrRecordingEncoder) Close()             { e.closed.Add(1) }

func TestHostStaticCachedFrameIDROnConnectAndPLIDebounceAndRefSafety(t *testing.T) {
	serverConn, hostConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer hostConn.Close()

	recEnc := &idrRecordingEncoder{}
	fb := &fakeBackend{
		encFactory: func(_ encoder.Config) (encoder.VideoEncoder, error) { return recEnc, nil },
	}
	h := New(hostConn, Config{Token: "tok-static-idr", Backend: fb})
	defer h.Close()

	// Drain host writes so loopback socket never blocks.
	go func() {
		rd := ipc.NewReader(serverConn)
		for {
			if _, err := rd.ReadFrame(); err != nil {
				return
			}
		}
	}()

	// Capture one static frame BEFORE any WebRTC viewer connects -> Host retains it (refs: 1 -> 2, caller releases -> 1).
	f1 := newRefCountFrame(1280, 720)
	h.onCaptureFrame(f1)
	f1.Release()
	if got := f1.refs.Load(); got != 1 {
		t.Fatalf("expected Host lastFrame cache to hold exactly 1 ref, got %d", got)
	}

	// Stand up a connected loopback rtc.Sender.
	offerCh := make(chan string, 1)
	connectedCh := make(chan struct{}, 1)
	var iceMu sync.Mutex
	var sICE []webrtc.ICECandidateInit
	sender, err := rtc.NewSender(rtc.Options{StartBitrate: 4_000_000, MaxBitrate: 8_000_000}, rtc.Handlers{
		OnOffer: func(sdp string) { offerCh <- sdp },
		OnICE: func(c webrtc.ICECandidateInit) {
			iceMu.Lock()
			sICE = append(sICE, c)
			iceMu.Unlock()
		},
		OnState: func(st string) {
			if st == "connected" {
				select {
				case connectedCh <- struct{}{}:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewSender: %v", err)
	}
	defer func() { _ = sender.Close() }()

	rcvME := &webrtc.MediaEngine{}
	if err := rtc.RegisterCodecs(rcvME, false, false, false); err != nil {
		t.Fatalf("RegisterCodecs: %v", err)
	}
	rcvPC, err := webrtc.NewAPI(webrtc.WithMediaEngine(rcvME)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	defer func() { _ = rcvPC.Close() }()
	rcvPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = sender.AddICE(c.ToJSON())
		}
	})
	if err := rcvPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: <-offerCh}); err != nil {
		t.Fatalf("SetRemoteDescription: %v", err)
	}
	ans, err := rcvPC.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("CreateAnswer: %v", err)
	}
	if err := rcvPC.SetLocalDescription(ans); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}
	if err := sender.SetAnswer(ans.SDP); err != nil {
		t.Fatalf("SetAnswer: %v", err)
	}
	fed := 0
	connDeadline := time.Now().Add(5 * time.Second)
	for {
		iceMu.Lock()
		for fed < len(sICE) {
			_ = rcvPC.AddICECandidate(sICE[fed])
			fed++
		}
		iceMu.Unlock()
		select {
		case <-connectedCh:
			goto connected
		case <-time.After(20 * time.Millisecond):
			if time.Now().After(connDeadline) {
				t.Fatal("timed out waiting for loopback sender connected")
			}
		}
	}

connected:
	sess := &viewerSession{
		viewerID:  "v-static",
		sender:    sender,
		codecMode: sender.BoundMode(),
		targetFPS: 30,
	}

	// 1. Trigger immediate IDR on connect (no new capture frames arriving!) -> encodes cached frame with forceKey=true.
	h.reencodeCachedFrameForSession(sess, true)
	recEnc.mu.Lock()
	countAfterConnect := len(recEnc.keyFlags)
	firstWasKey := countAfterConnect > 0 && recEnc.keyFlags[0]
	recEnc.mu.Unlock()
	if countAfterConnect != 1 || !firstWasKey {
		t.Fatalf("expected 1 immediate IDR encode from cached frame on connect, got count=%d key=%v", countAfterConnect, firstWasKey)
	}

	// 2. Rapid PLI burst within 150ms debounce window is coalesced (0 extra encodes).
	h.reencodeCachedFrameForSession(sess, true)
	h.reencodeCachedFrameForSession(sess, true)
	recEnc.mu.Lock()
	countAfterBurst := len(recEnc.keyFlags)
	recEnc.mu.Unlock()
	if countAfterBurst != 1 {
		t.Fatalf("expected 150ms PLI debounce to suppress burst re-encodes, got %d encodes", countAfterBurst)
	}

	// 3. Non-debounced codec bind immediately emits an IDR keyframe.
	h.reencodeCachedFrameForSession(sess, false)
	recEnc.mu.Lock()
	countAfterBind := len(recEnc.keyFlags)
	secondWasKey := countAfterBind == 2 && recEnc.keyFlags[1]
	recEnc.mu.Unlock()
	if countAfterBind != 2 || !secondWasKey {
		t.Fatalf("expected immediate IDR on codec bind, got count=%d key=%v", countAfterBind, secondWasKey)
	}

	// 4. Close() releases cached frame cleanly (refcount reaches 0 -> zero IOSurface leak).
	h.Close()
	if got := f1.refs.Load(); got != 0 {
		t.Fatalf("expected Host.Close() to release cached frame (refs=0), got %d", got)
	}
}

func TestHostInProcessLockProbeAndWindowsDiffPolling(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	var inProcLocked atomic.Bool
	var lockProbeCalls atomic.Int32

	h := New(hostConn, Config{
		Token:                 "tok-lock-win-diff",
		Backend:               fb,
		Controller:            mc,
		IsScreenLocked:        func() bool { lockProbeCalls.Add(1); return inProcLocked.Load() },
		PulseInterval:         10 * time.Second,
		StatsInterval:         10 * time.Second,
		ClipboardPollInterval: 10 * time.Second,
		LockPollInterval:      30 * time.Millisecond,
		WindowsPollInterval:   35 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- h.Run(ctx) }()

	rd := ipc.NewReader(clientConn)
	_, _ = rd.ReadFrame() // hello

	var winBroadcasts atomic.Int32
	var lockedSeen atomic.Bool
	go func() {
		for {
			f, err := rd.ReadFrame()
			if err != nil {
				return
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
			if json.Unmarshal(env.Message, &probe) != nil {
				continue
			}
			if probe.Type == "windows" {
				winBroadcasts.Add(1)
			} else if probe.Type == "status" {
				var st ipc.StatusMessage
				if json.Unmarshal(env.Message, &st) == nil && st.Locked {
					lockedSeen.Store(true)
				}
			}
		}
	}()

	// Wait for several windows poll cycles with unchanged list -> must broadcast only ONCE (initial snapshot).
	deadline := time.Now().Add(2 * time.Second)
	for (winBroadcasts.Load() < 1 || lockProbeCalls.Load() < 3) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(110 * time.Millisecond)
	if got := winBroadcasts.Load(); got != 1 {
		t.Fatalf("expected exactly 1 windows broadcast while list unchanged, got %d", got)
	}

	// Mutate window list -> windowsLoop detects diff and broadcasts updated list.
	mc.mu.Lock()
	mc.windows = append(mc.windows, ipc.WindowSummary{
		ID: 303, PID: 700, App: "Notes", Title: "New",
		Bounds: ipc.Rect{X: 50, Y: 50, Width: 500, Height: 400}, DisplayID: 1,
	})
	mc.mu.Unlock()
	deadline = time.Now().Add(2 * time.Second)
	for winBroadcasts.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if winBroadcasts.Load() < 2 {
		t.Fatalf("expected windowsLoop to broadcast when window list changed")
	}

	// Trigger lock via in-process probe -> transitions host to locked with 0 ctrl.LockStatus IPC calls!
	inProcLocked.Store(true)
	deadline = time.Now().Add(2 * time.Second)
	for !lockedSeen.Load() && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if !lockedSeen.Load() {
		t.Fatalf("expected in-process IsScreenLocked probe to transition host into locked state")
	}

	cancel()
	_ = clientConn.Close()
	<-runDone
}

type stopCallbackStream struct {
	fakeStream
	onStop func()
}

func (s *stopCallbackStream) Stop() {
	if s.onStop != nil {
		s.onStop()
	}
	s.fakeStream.Stop()
}

func TestHostMoveWindowOntoPhoneSkipsAfterVirtualDisplayDestroyed(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	fb := &fakeBackend{}
	mc := newMockController()
	h := New(hostConn, Config{
		Token:      "tok-move-race",
		Backend:    fb,
		Controller: mc,
	})
	defer h.Close()

	// Clear phoneInfo before moveWindowOntoPhoneDisplay acquires vdOpMu
	// (simulating disablePhoneDisplayLocked winning the race right before focus_window).
	h.mu.Lock()
	h.mode = "display"
	h.phoneInfo = nil
	origBounds := mc.windows[1].Bounds
	h.mu.Unlock()

	h.moveWindowOntoPhoneDisplay(context.Background(), 42, mc.windows[1].ID)

	mc.mu.Lock()
	gotBounds := mc.windows[1].Bounds
	mc.mu.Unlock()
	if gotBounds != origBounds {
		t.Fatalf("expected window 202 NOT to move onto destroyed virtual display, orig=%+v got=%+v", origBounds, gotBounds)
	}
}

func TestHostRestartCaptureDropsTrailingOldStreamFrameAndCancelsInFlightStart(t *testing.T) {
	clientConn, hostConn := net.Pipe()
	defer clientConn.Close()
	defer hostConn.Close()

	var capturedStartCtx context.Context
	startEntered := make(chan struct{})
	startCtxCanceled := make(chan struct{})

	fb := &fakeBackend{}
	h := New(hostConn, Config{
		Token:   "tok-trailing-frame",
		Backend: fb,
	})
	defer h.Close()

	// 1. Install a stream whose Stop() fires a trailing OnFrame callback from the old generation.
	staleFrame := newRefCountFrame(1280, 720)
	var oldOnFrame func(capture.Frame)
	fb.mu.Lock()
	fb.startHook = func(opts capture.Options) (capture.Stream, error) {
		oldOnFrame = opts.OnFrame
		return &stopCallbackStream{
			onStop: func() {
				if oldOnFrame != nil {
					oldOnFrame(staleFrame)
				}
			},
		}, nil
	}
	fb.mu.Unlock()

	h.mu.Lock()
	h.hasScreenPerm = true
	h.displayID = 1
	h.mu.Unlock()
	if err := h.restartCaptureLocked(false); err != nil {
		t.Fatalf("initial restartCaptureLocked: %v", err)
	}

	// 2. Second restart stops the old stream (triggering trailing frame) and blocks in StartCapture
	//    waiting on opts.Ctx cancellation when source switches mid-lookup.
	fb.mu.Lock()
	fb.startHook = func(opts capture.Options) (capture.Stream, error) {
		capturedStartCtx = opts.Ctx
		close(startEntered)
		<-opts.Ctx.Done()
		close(startCtxCanceled)
		return nil, opts.Ctx.Err()
	}
	fb.mu.Unlock()

	errCh := make(chan error, 1)
	go func() { errCh <- h.restartCaptureLocked(false) }()

	<-startEntered
	// Trailing frame from oldStream.Stop() must NEVER be cached in h.lastFrame.
	if cached := h.retainLastFrame(); cached != nil {
		cached.Release()
		t.Fatal("expected trailing frame from stopped old stream to be dropped, not cached")
	}

	// Switching source increments captureGen and cancels the in-flight StartCapture ctx immediately.
	h.mu.Lock()
	h.displayID = 2
	h.recomputeTargetSizeForCurrentSourceLocked()
	h.mu.Unlock()

	select {
	case <-startCtxCanceled:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("expected in-flight StartCapture ctx to cancel promptly on source switch")
	}
	if capturedStartCtx == nil || !errors.Is(capturedStartCtx.Err(), context.Canceled) {
		t.Fatalf("expected canceled start ctx, got %v", capturedStartCtx)
	}
	if err := <-errCh; !errors.Is(err, errCaptureSuperseded) {
		t.Fatalf("expected errCaptureSuperseded after ctx cancel, got %v", err)
	}
}
