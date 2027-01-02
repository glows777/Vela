package host

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/control"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/rtc"
)

type mockController struct {
	mu             sync.Mutex
	pointers       []control.PointerRequest
	scrolls        []control.ScrollRequest
	scrollTos      []control.ScrollToRequest
	keys           []control.KeyRequest
	texts          []control.TextRequest
	windows        []ipc.WindowSummary
	focusedIDs     []uint32
	closedIDs      []uint32
	movedWindows   []struct {
		pid    int32
		wid    uint32
		bounds ipc.Rect
	}
	closeErr       error
	focusPrevCalls int

	clipSnap      control.ClipboardSnapshot
	clipSetTexts  []string
	locked        bool
	lockNowCalls  int
	unlockPass    string
	unlockErr     error
	unlockStatus  string
	lockCapCalls  atomic.Int32
	closed        atomic.Bool
}

func newMockController() *mockController {
	return &mockController{
		windows: []ipc.WindowSummary{
			{
				ID: 101, PID: 500, App: "Terminal", BundleID: "com.apple.Terminal",
				Title: "zsh", Bounds: ipc.Rect{X: 10, Y: 20, Width: 800, Height: 600},
				DisplayID: 1, Focused: true,
			},
			{
				ID: 202, PID: 600, App: "Notes", BundleID: "com.apple.Notes",
				Title: "Scratch", Bounds: ipc.Rect{X: 50, Y: 60, Width: 700, Height: 500},
				DisplayID: 1, Focused: false,
			},
		},
		clipSnap: control.ClipboardSnapshot{ChangeCount: 1, Transient: false, Text: "initial", HasText: true},
	}
}

func (m *mockController) Pointer(_ context.Context, req control.PointerRequest) error {
	m.mu.Lock()
	m.pointers = append(m.pointers, req)
	m.mu.Unlock()
	return nil
}

func (m *mockController) Scroll(_ context.Context, req control.ScrollRequest) error {
	m.mu.Lock()
	m.scrolls = append(m.scrolls, req)
	m.mu.Unlock()
	return nil
}

func (m *mockController) ScrollTo(_ context.Context, req control.ScrollToRequest) error {
	m.mu.Lock()
	m.scrollTos = append(m.scrollTos, req)
	m.mu.Unlock()
	return nil
}

func (m *mockController) Key(_ context.Context, req control.KeyRequest) error {
	m.mu.Lock()
	m.keys = append(m.keys, req)
	m.mu.Unlock()
	return nil
}

func (m *mockController) Text(_ context.Context, req control.TextRequest) error {
	m.mu.Lock()
	m.texts = append(m.texts, req)
	m.mu.Unlock()
	return nil
}

func (m *mockController) WindowsList(_ context.Context) ([]ipc.WindowSummary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]ipc.WindowSummary, len(m.windows))
	copy(out, m.windows)
	return out, nil
}

func (m *mockController) FocusWindow(_ context.Context, windowID uint32) (*ipc.WindowSummary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.focusedIDs = append(m.focusedIDs, windowID)
	for i := range m.windows {
		m.windows[i].Focused = m.windows[i].ID == windowID
		if m.windows[i].ID == windowID {
			cp := m.windows[i]
			return &cp, nil
		}
	}
	return nil, errors.New("not found")
}

func (m *mockController) CloseWindow(_ context.Context, windowID uint32) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closedIDs = append(m.closedIDs, windowID)
	if m.closeErr != nil {
		return m.closeErr
	}
	filtered := m.windows[:0]
	for _, w := range m.windows {
		if w.ID != windowID {
			filtered = append(filtered, w)
		}
	}
	m.windows = filtered
	return nil
}

func (m *mockController) MoveWindow(_ context.Context, pid int32, windowID uint32, bounds ipc.Rect) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.movedWindows = append(m.movedWindows, struct {
		pid    int32
		wid    uint32
		bounds ipc.Rect
	}{pid: pid, wid: windowID, bounds: bounds})
	for i := range m.windows {
		if m.windows[i].ID == windowID {
			m.windows[i].Bounds = bounds
		}
	}
	return nil
}

func (m *mockController) FocusPrevious(_ context.Context) (*ipc.WindowSummary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.focusPrevCalls++
	if len(m.windows) > 0 {
		cp := m.windows[0]
		return &cp, nil
	}
	return nil, nil
}

func (m *mockController) ClipboardGet(_ context.Context) (control.ClipboardSnapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.clipSnap, nil
}

func (m *mockController) ClipboardSet(_ context.Context, text string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.clipSetTexts = append(m.clipSetTexts, text)
	m.clipSnap = control.ClipboardSnapshot{
		ChangeCount: m.clipSnap.ChangeCount + 1,
		Transient:   false,
		Text:        text,
		HasText:     true,
	}
	return m.clipSnap.ChangeCount, nil
}

func (m *mockController) LockStatus(_ context.Context) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.locked, nil
}

func (m *mockController) LockCapture(_ context.Context, _ uint32, maxWidth int, _ float64) (control.LockFrame, error) {
	m.lockCapCalls.Add(1)
	if maxWidth <= 0 {
		maxWidth = 640
	}
	return control.LockFrame{
		Width:  uint16(maxWidth),
		Height: 360,
		JPEG:   minimalJPEG,
	}, nil
}

func (m *mockController) LockNow(_ context.Context) error {
	m.mu.Lock()
	m.lockNowCalls++
	m.locked = true
	m.mu.Unlock()
	return nil
}

func (m *mockController) Unlock(_ context.Context, password string) (control.UnlockResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.unlockPass = password
	if m.unlockErr != nil {
		return control.UnlockResult{Status: "error"}, m.unlockErr
	}
	if !m.locked {
		return control.UnlockResult{Status: "not_locked"}, nil
	}
	if m.unlockStatus != "" {
		if m.unlockStatus == "unlocked" {
			m.locked = false
		}
		return control.UnlockResult{Status: m.unlockStatus}, nil
	}
	m.locked = false
	return control.UnlockResult{Status: "unlocked"}, nil
}

func (m *mockController) Close() error {
	m.closed.Store(true)
	return nil
}

func TestHostControlLockStateMachineClipboardAndWindows(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	capStarted := make(chan struct{}, 8)
	backend := &fakeBackend{captureStartedCh: capStarted}
	ctrl := newMockController()

	h := New(clientConn, Config{
		Token:                 "slice3-ctrl-token",
		Version:               "0.18.0-test",
		Backend:               backend,
		Controller:            ctrl,
		PulseInterval:         500 * time.Millisecond,
		StatsInterval:         500 * time.Millisecond,
		ClipboardPollInterval: 20 * time.Millisecond,
		LockPollInterval:      25 * time.Millisecond,
		LockFrameInterval:     30 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	// Background reader collecting all IPC JSON + binary frames.
	var rxMu sync.Mutex
	var jsonFrames []string
	var binaryFrames int
	go func() {
		for {
			fr, err := rd.ReadFrame()
			if err != nil {
				return
			}
			rxMu.Lock()
			if fr.Kind == ipc.FrameKindJSON {
				jsonFrames = append(jsonFrames, string(fr.Payload))
			} else if fr.Kind == ipc.FrameKindBinary {
				if _, _, _, _, err := ipc.DecodeBinaryJPEGFrame(fr.Payload); err == nil {
					binaryFrames++
				}
			}
			rxMu.Unlock()
		}
	}()

	waitCond := func(desc string, fn func() bool) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if fn() {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s", desc)
	}

	// 1. Initial capture + windows broadcast arrives.
	select {
	case <-capStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("initial capture did not start")
	}
	waitCond("initial windows broadcast", func() bool {
		rxMu.Lock()
		defer rxMu.Unlock()
		for _, s := range jsonFrames {
			if strings.Contains(s, `"type":"windows"`) && strings.Contains(s, `"Terminal"`) {
				return true
			}
		}
		return false
	})

	// 2. Single-window selection propagates windowId into pointer & text calls.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-a",
		Message:  json.RawMessage(`{"type":"select_window","windowId":101}`),
	})
	select {
	case <-capStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("window capture did not start")
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-a",
		Message:  json.RawMessage(`{"type":"pointer","action":"click","x":0.5,"y":0.5,"fresh":true}`),
	})
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-a",
		Message:  json.RawMessage(`{"type":"text","text":"你好"}`),
	})
	waitCond("window-scoped pointer & text", func() bool {
		ctrl.mu.Lock()
		defer ctrl.mu.Unlock()
		return len(ctrl.pointers) == 1 && ctrl.pointers[0].WindowID == 101 && ctrl.pointers[0].Fresh &&
			len(ctrl.texts) == 1 && ctrl.texts[0].WindowID == 101 && ctrl.texts[0].Text == "你好"
	})

	// 3. Focus, focus_previous, and close_window (closing active window 101 falls back to display).
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "viewer-a", Message: json.RawMessage(`{"type":"focus_window","windowId":202}`)})
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "viewer-a", Message: json.RawMessage(`{"type":"focus_previous"}`)})
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "viewer-a", Message: json.RawMessage(`{"type":"close_window","windowId":101}`)})
	waitCond("window controls + fallback to display", func() bool {
		ctrl.mu.Lock()
		ok := len(ctrl.focusedIDs) == 1 && ctrl.focusedIDs[0] == 202 &&
			ctrl.focusPrevCalls == 1 && len(ctrl.closedIDs) == 1 && ctrl.closedIDs[0] == 101
		ctrl.mu.Unlock()
		if !ok {
			return false
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		return h.mode == "display" && h.windowID == 0
	})

	// 4. Clipboard bidirectional sync:
	//    (a) Remote clipboard write -> echo suppressed.
	//    (b) Transient Mac clipboard change -> strictly skipped (password manager safety!).
	//    (c) Normal Mac clipboard change -> broadcast to viewers.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-a",
		Message:  json.RawMessage(`{"type":"clipboard","text":"remote-echo-test"}`),
	})
	waitCond("remote clipboard set", func() bool {
		ctrl.mu.Lock()
		defer ctrl.mu.Unlock()
		return len(ctrl.clipSetTexts) == 1 && ctrl.clipSetTexts[0] == "remote-echo-test"
	})
	time.Sleep(60 * time.Millisecond)

	// Simulate transient password manager copy on Mac.
	ctrl.mu.Lock()
	ctrl.clipSnap = control.ClipboardSnapshot{
		ChangeCount: ctrl.clipSnap.ChangeCount + 1,
		Transient:   true,
		Text:        "1Password-Secret-DoNotSync",
		HasText:     false,
	}
	ctrl.mu.Unlock()
	time.Sleep(60 * time.Millisecond)

	// Simulate normal Mac clipboard copy.
	ctrl.mu.Lock()
	ctrl.clipSnap = control.ClipboardSnapshot{
		ChangeCount: ctrl.clipSnap.ChangeCount + 1,
		Transient:   false,
		Text:        "mac-copied-hello",
		HasText:     true,
	}
	ctrl.mu.Unlock()

	waitCond("normal mac clipboard broadcast", func() bool {
		rxMu.Lock()
		defer rxMu.Unlock()
		for _, s := range jsonFrames {
			if strings.Contains(s, "remote-echo-test") {
				t.Errorf("remote clipboard write echoed back: %s", s)
			}
			if strings.Contains(s, "1Password-Secret-DoNotSync") {
				t.Errorf("transient clipboard leaked: %s", s)
			}
			if strings.Contains(s, `"type":"clipboard"`) && strings.Contains(s, "mac-copied-hello") {
				return true
			}
		}
		return false
	})

	// 5. Lock Screen state machine:
	//    `lock` cmd -> enters locked mode, pauses SCStream, emits lock JPEG binary frames.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "supervisor", Message: json.RawMessage(`{"type":"lock"}`)})
	waitCond("locked status + lock_capture binary frames", func() bool {
		rxMu.Lock()
		defer rxMu.Unlock()
		hasLockedStatus := false
		for _, s := range jsonFrames {
			if strings.Contains(s, `"mode":"locked"`) && strings.Contains(s, `"locked":true`) {
				hasLockedStatus = true
			}
		}
		return hasLockedStatus && binaryFrames > 0 && ctrl.lockCapCalls.Load() > 0
	})

	//    `unlock` cmd -> targeted to viewer-a only, canary password never leaked, transitions back to unlocked & rebuilds SCStream.
	canary := "CanaryUnlockPass#2027!"
	startsBeforeUnlock := func() int {
		backend.mu.Lock()
		defer backend.mu.Unlock()
		return backend.startAttempts
	}()
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-a",
		Message:  json.RawMessage(`{"type":"unlock","password":"` + canary + `"}`),
	})
	waitCond("targeted unlock_result + unlocked status + SCStream rebuild", func() bool {
		rxMu.Lock()
		gotTargetedUnlock := false
		gotUnlockedStatus := false
		for _, s := range jsonFrames {
			if strings.Contains(s, canary) {
				t.Errorf("unlock password canary leaked in IPC stream: %s", s)
			}
			if strings.Contains(s, `"targetViewerId":"viewer-a"`) && strings.Contains(s, `"type":"unlock_result"`) && strings.Contains(s, `"status":"unlocked"`) {
				gotTargetedUnlock = true
			}
			if strings.Contains(s, `"mode":"display"`) && strings.Contains(s, `"locked":false`) {
				gotUnlockedStatus = true
			}
		}
		rxMu.Unlock()
		backend.mu.Lock()
		rebuilt := backend.startAttempts > startsBeforeUnlock
		backend.mu.Unlock()
		return gotTargetedUnlock && gotUnlockedStatus && rebuilt
	})

	// 6. Clean shutdown closes Controller cleanly.
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Host.Run error: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("Host.Run did not shut down within 1s")
	}
	if !ctrl.closed.Load() {
		t.Fatal("expected Controller.Close() to be called on Host shutdown")
	}
}

func TestHostWebRTCDataChannelsForwardMotionAndInputToController(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{}
	ctrl := newMockController()
	h := New(clientConn, Config{
		Token:                 "dc-hid-token",
		Version:               "0.18.0-test",
		Backend:               backend,
		Controller:            ctrl,
		PulseInterval:         500 * time.Millisecond,
		StatsInterval:         500 * time.Millisecond,
		ClipboardPollInterval: 500 * time.Millisecond,
		LockPollInterval:      500 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	offerCh := make(chan string, 1)
	iceCh := make(chan webrtc.ICECandidateInit, 32)
	connectedCh := make(chan struct{}, 1)
	go func() {
		for {
			fr, err := rd.ReadFrame()
			if err != nil {
				return
			}
			if fr.Kind != ipc.FrameKindJSON {
				continue
			}
			var env struct {
				Message json.RawMessage `json:"message"`
			}
			if json.Unmarshal(fr.Payload, &env) != nil {
				continue
			}
			var probe ipc.ViewerTypeProbe
			if json.Unmarshal(env.Message, &probe) != nil {
				continue
			}
			switch probe.Type {
			case "rtc_offer":
				var msg ipc.RtcOfferMessage
				if json.Unmarshal(env.Message, &msg) == nil {
					offerCh <- msg.SDP
				}
			case "rtc_ice":
				var msg ipc.RtcIceMessage
				if json.Unmarshal(env.Message, &msg) == nil {
					iceCh <- webrtc.ICECandidateInit{
						Candidate:     msg.Candidate,
						SDPMid:        msg.SDPMid,
						SDPMLineIndex: msg.SDPMLineIndex,
					}
				}
			case "rtc":
				var msg ipc.RtcStateMessage
				if json.Unmarshal(env.Message, &msg) == nil && msg.State == "connected" {
					select {
					case connectedCh <- struct{}{}:
					default:
					}
				}
			}
		}
	}()

	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-dc",
		Message:  json.RawMessage(`{"type":"rtc_start","audio":false,"codecs":["h264_high"]}`),
	})

	var offerSDP string
	select {
	case offerSDP = <-offerCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for rtc_offer")
	}

	rcvME := &webrtc.MediaEngine{}
	if err := rtc.RegisterCodecs(rcvME, false, false, false); err != nil {
		t.Fatalf("RegisterCodecs: %v", err)
	}
	rcvPC, err := webrtc.NewAPI(webrtc.WithMediaEngine(rcvME)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	defer func() { _ = rcvPC.Close() }()

	inputOpen := make(chan *webrtc.DataChannel, 1)
	rcvPC.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() == "input" {
			dc.OnOpen(func() { inputOpen <- dc })
		}
	})
	unordered, maxRetx, neg, mid := false, uint16(0), true, rtc.MotionChannelID
	motionDC, err := rcvPC.CreateDataChannel("motion", &webrtc.DataChannelInit{
		Ordered: &unordered, MaxRetransmits: &maxRetx, Negotiated: &neg, ID: &mid,
	})
	if err != nil {
		t.Fatalf("CreateDataChannel motion: %v", err)
	}
	motionOpen := make(chan struct{}, 1)
	motionDC.OnOpen(func() { close(motionOpen) })

	rcvPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			b, _ := json.Marshal(ipc.RtcIceMessage{
				Type: "rtc_ice", Candidate: c.ToJSON().Candidate,
				SDPMid: c.ToJSON().SDPMid, SDPMLineIndex: c.ToJSON().SDPMLineIndex,
			})
			_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "viewer-dc", Message: b})
		}
	})

	if err := rcvPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offerSDP}); err != nil {
		t.Fatalf("SetRemoteDescription: %v", err)
	}
	ans, err := rcvPC.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("CreateAnswer: %v", err)
	}
	if err := rcvPC.SetLocalDescription(ans); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}
	ansBytes, _ := json.Marshal(ipc.RtcAnswerCommand{Type: "rtc_answer", SDP: ans.SDP})
	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "cmd", ViewerID: "viewer-dc", Message: ansBytes})

	go func() {
		for cand := range iceCh {
			_ = rcvPC.AddICECandidate(cand)
		}
	}()

	var inDC *webrtc.DataChannel
	select {
	case <-connectedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("WebRTC did not connect")
	}
	select {
	case inDC = <-inputOpen:
	case <-time.After(3 * time.Second):
		t.Fatal("input DC did not open")
	}
	select {
	case <-motionOpen:
	case <-time.After(3 * time.Second):
		t.Fatal("motion DC did not open")
	}

	// Send motion packets (seq 10 accepted, stale seq 9 dropped, seq 11 accepted).
	_ = motionDC.SendText(`{"type":"pointer","action":"move","x":0.25,"y":0.25,"seq":10}`)
	_ = motionDC.SendText(`{"type":"pointer","action":"move","x":0.99,"y":0.99,"seq":9}`)
	_ = motionDC.SendText(`{"type":"pointer","action":"move","x":0.75,"y":0.75,"seq":11}`)

	// Send ordered input HID events on `input` DC.
	_ = inDC.SendText(`{"type":"pointer","action":"click","x":0.5,"y":0.5}`)
	_ = inDC.SendText(`{"type":"scroll","dx":0,"dy":-60,"x":0.5,"y":0.5}`)
	_ = inDC.SendText(`{"type":"scroll_to","value":0.5,"axis":"vertical"}`)
	_ = inDC.SendText(`{"type":"key","key":"k","modifiers":["cmd"]}`)
	_ = inDC.SendText(`{"type":"text","text":"dc-hello"}`)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ctrl.mu.Lock()
		ok := len(ctrl.pointers) >= 2 && len(ctrl.scrolls) == 1 && len(ctrl.scrollTos) == 1 &&
			len(ctrl.keys) == 1 && len(ctrl.texts) == 1
		// Verify stale seq=9 (0.99, 0.99) was NEVER forwarded!
		for _, p := range ctrl.pointers {
			if p.X == 0.99 && p.Y == 0.99 {
				ctrl.mu.Unlock()
				t.Fatal("stale motion packet seq=9 was forwarded to Controller")
			}
		}
		ctrl.mu.Unlock()
		if ok {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	ctrl.mu.Lock()
	defer ctrl.mu.Unlock()
	if len(ctrl.scrolls) != 1 || len(ctrl.scrollTos) != 1 || len(ctrl.keys) != 1 || len(ctrl.texts) != 1 {
		t.Fatalf("missing DC input events: ptrs=%d scrolls=%d scrollTos=%d keys=%d texts=%d",
			len(ctrl.pointers), len(ctrl.scrolls), len(ctrl.scrollTos), len(ctrl.keys), len(ctrl.texts))
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	<-done
}

func TestHostAutoRelockCompletesBeforeImmediateShutdown(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{}
	ctrl := newMockController()
	h := New(clientConn, Config{
		Token:         "relock-shutdown-token",
		Version:       "0.18.0-test",
		Backend:       backend,
		Controller:    ctrl,
		PulseInterval: 500 * time.Millisecond,
		StatsInterval: 500 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)
	go func() {
		for {
			if _, err := rd.ReadFrame(); err != nil {
				return
			}
		}
	}()

	// Send `lock` immediately followed by `shutdown` (exact ScreenHostSupervisor auto-relock sequence).
	if err := wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "supervisor",
		Message:  json.RawMessage(`{"type":"lock"}`),
	}); err != nil {
		t.Fatalf("write lock: %v", err)
	}
	if err := wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"}); err != nil {
		t.Fatalf("write shutdown: %v", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Host.Run error: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("Host.Run did not exit within 1s")
	}

	ctrl.mu.Lock()
	locks := ctrl.lockNowCalls
	ctrl.mu.Unlock()
	if locks != 1 {
		t.Fatalf("expected LockNow to complete before shutdown (want 1, got %d)", locks)
	}
}

func TestHostCloseWindowFailurePreservesWindowCaptureAndSerializesMotion(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	capStarted := make(chan struct{}, 8)
	backend := &fakeBackend{captureStartedCh: capStarted}
	ctrl := newMockController()
	ctrl.closeErr = errors.New("permission_denied: accessibility_permission_required")

	h := New(clientConn, Config{
		Token:         "close-err-motion-order-token",
		Version:       "0.18.0-test",
		Backend:       backend,
		Controller:    ctrl,
		PulseInterval: 500 * time.Millisecond,
		StatsInterval: 500 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)
	go func() {
		for {
			if _, err := rd.ReadFrame(); err != nil {
				return
			}
		}
	}()

	// Wait for initial display capture, then switch to window 101.
	<-capStarted
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-1",
		Message:  json.RawMessage(`{"type":"select_window","windowId":101}`),
	})
	<-capStarted

	startsBeforeClose := func() int {
		backend.mu.Lock()
		defer backend.mu.Unlock()
		return backend.startAttempts
	}()

	// Attempt to close window 101 while CloseWindow fails -> must preserve window capture!
	_ = wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-1",
		Message:  json.RawMessage(`{"type":"close_window","windowId":101}`),
	})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ctrl.mu.Lock()
		seen := len(ctrl.closedIDs) == 1
		ctrl.mu.Unlock()
		if seen {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)

	h.mu.Lock()
	modeAfter := h.mode
	winAfter := h.windowID
	h.mu.Unlock()
	backend.mu.Lock()
	startsAfter := backend.startAttempts
	backend.mu.Unlock()

	if modeAfter != "window" || winAfter != 101 || startsAfter != startsBeforeClose {
		t.Fatalf("failed close_window must preserve window capture (mode=%q win=%d starts=%d->%d)",
			modeAfter, winAfter, startsBeforeClose, startsAfter)
	}

	// Enqueue stale motion right before discrete down + up; up must be the final pointer event.
	h.enqueueMotion([]byte(`{"type":"pointer","action":"move","x":0.1,"y":0.1}`))
	h.enqueueInput("viewer-1", json.RawMessage(`{"type":"pointer","action":"down","x":0.5,"y":0.5,"fresh":true}`))
	h.enqueueMotion([]byte(`{"type":"pointer","action":"move","x":0.2,"y":0.2}`))
	h.enqueueInput("viewer-1", json.RawMessage(`{"type":"pointer","action":"up","x":0.6,"y":0.6}`))

	ptrDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(ptrDeadline) {
		ctrl.mu.Lock()
		hasUp := false
		for _, p := range ctrl.pointers {
			if p.Action == "up" {
				hasUp = true
			}
		}
		ctrl.mu.Unlock()
		if hasUp {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(40 * time.Millisecond)

	ctrl.mu.Lock()
	last := ctrl.pointers[len(ctrl.pointers)-1]
	ctrl.mu.Unlock()
	if last.Action != "up" || last.X != 0.6 || last.Y != 0.6 {
		t.Fatalf("expected final pointer event to be up(0.6,0.6) with no trailing stale move, got %+v", last)
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	<-done
}

func TestHostBoundaryValidationClipboardDedupAndLockCaptureRace(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{
		failFirstStarts: 1,
		startDelay:      80 * time.Millisecond,
	}
	ctrl := newMockController()
	h := New(clientConn, Config{
		Token:                 "audit-fixes-token",
		Version:               "0.18.0-test",
		Backend:               backend,
		Controller:            ctrl,
		PulseInterval:         500 * time.Millisecond,
		StatsInterval:         500 * time.Millisecond,
		ClipboardPollInterval: 20 * time.Millisecond,
		LockPollInterval:      25 * time.Millisecond,
		LockFrameInterval:     40 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	var rxMu sync.Mutex
	var jsonFrames []string
	go func() {
		for {
			fr, err := rd.ReadFrame()
			if err != nil {
				return
			}
			if fr.Kind == ipc.FrameKindJSON {
				rxMu.Lock()
				jsonFrames = append(jsonFrames, string(fr.Payload))
				rxMu.Unlock()
			}
		}
	}()

	// 1. Concurrent lock transition while StartCapture is in-flight failing:
	//    must NOT set lastError or leave watchdog active once locked!
	time.Sleep(15 * time.Millisecond)
	ctrl.mu.Lock()
	ctrl.locked = true
	ctrl.mu.Unlock()
	time.Sleep(130 * time.Millisecond)

	h.mu.Lock()
	lockedNow := h.locked
	modeNow := h.mode
	errNow := h.lastError
	h.mu.Unlock()
	if !lockedNow || modeNow != "locked" || errNow != "" {
		t.Fatalf("expected clean locked state with empty lastError, got locked=%v mode=%q err=%q", lockedNow, modeNow, errNow)
	}

	// Unlock cleanly so clipboard & input checks can proceed.
	ctrl.mu.Lock()
	ctrl.locked = false
	ctrl.mu.Unlock()
	time.Sleep(80 * time.Millisecond)

	// 2. Direct boundary validation on malformed / missing-field DC/WS commands:
	//    none of these invalid payloads may reach Controller!
	invalidInputs := []string{
		`{"type":"pointer","action":"click"}`,                       // missing x/y -> must NOT click (0,0)
		`{"type":"pointer","action":"click","x":1.5,"y":0.5}`,       // out-of-range x
		`{"type":"pointer","action":"teleport","x":0.5,"y":0.5}`,    // invalid action
		`{"type":"clipboard"}`,                                      // missing text -> must NOT clear clipboard
		`{"type":"scroll","dx":10}`,                                 // missing dy
		`{"type":"scroll_to","value":1.5}`,                          // out-of-range value
		`{"type":"scroll_to","value":0.5,"axis":"diagonal"}`,        // invalid axis
		`{"type":"key","key":"a","modifiers":["hyper"]}`,            // invalid modifier
		`{"type":"key","key":"a","action":"hold"}`,                  // invalid key action
		`{"type":"text","text":""}`,                                 // empty text
		`{"type":"text","text":"` + strings.Repeat("a", 16385) + `"}`, // > 16384 chars
	}
	for _, raw := range invalidInputs {
		h.onInputDataChannel("viewer-1", []byte(raw))
	}
	h.onMotionDataChannel([]byte(`{"type":"pointer","action":"move"}`))
	h.onMotionDataChannel([]byte(`{"type":"pointer","action":"move","x":-0.1,"y":0.5}`))
	// Empty viewerID unlock must be rejected (defense in depth against broadcast).
	h.handleUnlock(ctx, "", json.RawMessage(`{"type":"unlock","password":"never-broadcast"}`))

	time.Sleep(80 * time.Millisecond)
	ctrl.mu.Lock()
	if len(ctrl.pointers) != 0 || len(ctrl.scrolls) != 0 || len(ctrl.scrollTos) != 0 ||
		len(ctrl.keys) != 0 || len(ctrl.texts) != 0 || len(ctrl.clipSetTexts) != 0 || ctrl.unlockPass != "" {
		t.Fatalf("invalid inputs leaked to Controller: ptr=%d scr=%d scrTo=%d key=%d txt=%d clip=%d unlock=%q",
			len(ctrl.pointers), len(ctrl.scrolls), len(ctrl.scrollTos), len(ctrl.keys), len(ctrl.texts), len(ctrl.clipSetTexts), ctrl.unlockPass)
	}
	ctrl.mu.Unlock()

	// 3. Clipboard dedup suppresses IME 0.8s restore echo (changeCount bumps with same text)
	//    and suppresses empty-string clipboard broadcasts.
	h.handleClipboardSet(ctx, "same-after-ime-restore")
	time.Sleep(40 * time.Millisecond)

	// Simulate IME restore bumping changeCount with identical text.
	ctrl.mu.Lock()
	ctrl.clipSnap = control.ClipboardSnapshot{
		ChangeCount: ctrl.clipSnap.ChangeCount + 1,
		Transient:   false,
		Text:        "same-after-ime-restore",
		HasText:     true,
	}
	ctrl.mu.Unlock()
	time.Sleep(60 * time.Millisecond)

	// Simulate empty-string clipboard change.
	ctrl.mu.Lock()
	ctrl.clipSnap = control.ClipboardSnapshot{
		ChangeCount: ctrl.clipSnap.ChangeCount + 1,
		Transient:   false,
		Text:        "",
		HasText:     true,
	}
	ctrl.mu.Unlock()
	time.Sleep(60 * time.Millisecond)

	rxMu.Lock()
	for _, s := range jsonFrames {
		if strings.Contains(s, `"type":"clipboard"`) {
			rxMu.Unlock()
			t.Fatalf("unexpected clipboard broadcast on IME restore echo or empty string: %s", s)
		}
	}
	rxMu.Unlock()

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	<-done
}

func TestHostWindowIconsForwardingDiffStabilityAndFrameBudget(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	ctrl := newMockController()
	ctrl.windows[0].Icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	ctrl.windows[1].Icon = ""

	h := New(clientConn, Config{
		Token:               "icon-diff-token",
		Version:             "0.19.0-test",
		Backend:             &fakeBackend{},
		Controller:          ctrl,
		PulseInterval:       500 * time.Millisecond,
		StatsInterval:       500 * time.Millisecond,
		WindowsPollInterval: 20 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.Run(ctx) }()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	var rxMu sync.Mutex
	var windowsPayloads []string
	go func() {
		for {
			fr, err := rd.ReadFrame()
			if err != nil {
				return
			}
			if fr.Kind == ipc.FrameKindJSON && strings.Contains(string(fr.Payload), `"type":"windows"`) {
				rxMu.Lock()
				windowsPayloads = append(windowsPayloads, string(fr.Payload))
				rxMu.Unlock()
			}
		}
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rxMu.Lock()
		n := len(windowsPayloads)
		rxMu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Identical cached icons across multiple poll ticks MUST NOT trigger duplicate broadcasts.
	time.Sleep(80 * time.Millisecond)
	rxMu.Lock()
	initialCount := len(windowsPayloads)
	firstPayload := ""
	if initialCount > 0 {
		firstPayload = windowsPayloads[0]
	}
	rxMu.Unlock()
	if initialCount != 1 {
		t.Fatalf("expected exactly 1 windows broadcast for unchanged cached icons, got %d", initialCount)
	}
	if !strings.Contains(firstPayload, ctrl.windows[0].Icon) {
		t.Fatalf("expected windows broadcast to carry Icon base64, got: %s", firstPayload)
	}

	// Updating an icon triggers a single fresh diff broadcast.
	ctrl.mu.Lock()
	ctrl.windows[1].Icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII="
	ctrl.mu.Unlock()

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rxMu.Lock()
		n := len(windowsPayloads)
		rxMu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	rxMu.Lock()
	updatedCount := len(windowsPayloads)
	lastPayload := ""
	if updatedCount > 0 {
		lastPayload = windowsPayloads[updatedCount-1]
	}
	rxMu.Unlock()
	if updatedCount != 2 || !strings.Contains(lastPayload, ctrl.windows[1].Icon) {
		t.Fatalf("expected single updated broadcast carrying new icon, count=%d payload=%s", updatedCount, lastPayload)
	}

	// Verify TrimWindowsToFrameBudget keeps frontmost icons and stays within IPC frame cap.
	bigIcon := strings.Repeat("A", 10_000)
	many := make([]ipc.WindowSummary, 40)
	for i := range many {
		many[i] = ipc.WindowSummary{
			ID: uint32(i + 1), PID: int32(100 + i), App: "App", Title: "Win",
			Bounds: ipc.Rect{Width: 800, Height: 600}, DisplayID: 1, Icon: bigIcon,
		}
	}
	trimmed := ipc.TrimWindowsToFrameBudget(many, ipc.MaxJSONFrameBytes)
	raw, err := json.Marshal(ipc.HostEnvelope{
		Type:    "msg",
		Message: ipc.WindowsMessage{Type: "windows", Windows: trimmed},
	})
	if err != nil {
		t.Fatalf("marshal trimmed windows: %v", err)
	}
	if len(raw) > ipc.MaxJSONFrameBytes {
		t.Fatalf("trimmed windows frame %d exceeds MaxJSONFrameBytes %d", len(raw), ipc.MaxJSONFrameBytes)
	}
	if trimmed[0].Icon == "" {
		t.Fatal("expected frontmost window to retain its icon after frame budget trim")
	}
	if trimmed[len(trimmed)-1].Icon != "" {
		t.Fatal("expected trailing window icon to be trimmed to fit IPC frame budget")
	}

	// Regression: JSON-escaped characters (`<`, `>`, `&` expand 6x in Go json.Marshal)
	// must never bypass frame-budget trimming.
	escapedIcon := strings.Repeat("A", 8_000)
	escapedTitle := strings.Repeat("<", 60)
	escapedWins := make([]ipc.WindowSummary, 31)
	for i := range escapedWins {
		escapedWins[i] = ipc.WindowSummary{
			ID: uint32(i + 1), PID: int32(200 + i), App: "App", Title: escapedTitle,
			Bounds: ipc.Rect{Width: 800, Height: 600}, DisplayID: 1, Icon: escapedIcon,
		}
	}
	trimmedEscaped := ipc.TrimWindowsToFrameBudget(escapedWins, ipc.MaxJSONFrameBytes)
	rawEscaped, err := json.Marshal(ipc.HostEnvelope{
		Type:    "msg",
		Message: ipc.WindowsMessage{Type: "windows", Windows: trimmedEscaped},
	})
	if err != nil {
		t.Fatalf("marshal trimmed escaped windows: %v", err)
	}
	if len(rawEscaped) > ipc.MaxJSONFrameBytes {
		t.Fatalf("trimmed escaped windows frame %d exceeds MaxJSONFrameBytes %d", len(rawEscaped), ipc.MaxJSONFrameBytes)
	}
	if trimmedEscaped[0].Icon == "" {
		t.Fatal("expected frontmost escaped window to retain its icon")
	}
	if trimmedEscaped[len(trimmedEscaped)-1].Icon != "" {
		t.Fatal("expected trailing escaped window icon to be trimmed")
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	<-done
}

type failingOnceRW struct {
	mu      sync.Mutex
	failW   bool
	written []byte
}

func (f *failingOnceRW) Read([]byte) (int, error) { return 0, errors.New("eof") }
func (f *failingOnceRW) Write(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failW {
		return 0, errors.New("transient ipc write failure")
	}
	f.written = append(f.written, p...)
	return len(p), nil
}

func TestHostRefreshWindowsRetriesAfterSendFailure(t *testing.T) {
	rw := &failingOnceRW{failW: true}
	ctrl := newMockController()
	h := New(rw, Config{
		Token:      "retry-send-fail-token",
		Version:    "0.19.0-test",
		Backend:    &fakeBackend{},
		Controller: ctrl,
	})

	// First diff poll fails to write: must NOT commit lastWindows.
	h.refreshWindows(context.Background(), true)
	h.mu.Lock()
	committedAfterFailure := h.hasLastWindows
	h.mu.Unlock()
	if committedAfterFailure {
		t.Fatal("expected hasLastWindows to stay false when sendHostMessage fails")
	}

	// Once transport recovers, the next diff poll MUST retry and commit lastWindows.
	rw.mu.Lock()
	rw.failW = false
	rw.mu.Unlock()

	h.refreshWindows(context.Background(), true)
	h.mu.Lock()
	committedAfterSuccess := h.hasLastWindows
	h.mu.Unlock()
	if !committedAfterSuccess {
		t.Fatal("expected hasLastWindows to become true after sendHostMessage succeeds")
	}
	rw.mu.Lock()
	gotBytes := len(rw.written)
	rw.mu.Unlock()
	if gotBytes == 0 {
		t.Fatal("expected retry refreshWindows to write windows frame after recovery")
	}
}
