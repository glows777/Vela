package host

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/audio"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/encoder"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/permissions"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/privacy"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/rtc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

var minimalJPEG = []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9}

type fakeFrame struct {
	w, h int
}

func (f *fakeFrame) PixelBuffer() uintptr { return 1 }
func (f *fakeFrame) Size() (int, int)     { return f.w, f.h }
func (f *fakeFrame) EncodeJPEG(_ int, _ int) ([]byte, int, int, error) {
	return minimalJPEG, f.w, f.h, nil
}
func (f *fakeFrame) Retain()  {}
func (f *fakeFrame) Release() {}

type fakeStream struct {
	w, h    int
	audio   bool
	onStop  func(error)
	stopped atomic.Int32
}

func (s *fakeStream) Size() (int, int)              { return s.w, s.h }
func (s *fakeStream) AudioActive() bool             { return s.audio }
func (s *fakeStream) LastSampleAt() time.Time       { return time.Now() }
func (s *fakeStream) Reconfigure(_, _, _ int) error { return nil }
func (s *fakeStream) Stop()                         { s.stopped.Add(1) }

type fakeOpus struct {
	closed atomic.Int32
}

func (o *fakeOpus) Encode(_ []float32) ([][]byte, error) { return nil, nil }
func (o *fakeOpus) Close()                               { o.closed.Add(1) }

type fakeEncoder struct {
	encodeErr error
	closed    atomic.Int32
	fpsCalls  atomic.Int32
}

func (e *fakeEncoder) EncodePixelBuffer(_ uintptr, _ time.Duration, _ bool) error { return e.encodeErr }
func (e *fakeEncoder) SetBitrate(_ int)                                           {}
func (e *fakeEncoder) SetFrameRate(_ int)                                         { e.fpsCalls.Add(1) }
func (e *fakeEncoder) Flush()                                                     {}
func (e *fakeEncoder) Close()                                                     { e.closed.Add(1) }

type fakeBackend struct {
	mu               sync.Mutex
	onFrame          func(capture.Frame)
	onAlive          func()
	missingWindow    uint32
	missingDisplay   uint32
	startHook        func(capture.Options) (capture.Stream, error)
	startDelay       time.Duration
	failFirstStarts  int
	startAttempts    int
	starts           []capture.Options
	newEncErr        error
	newEncCalls      int
	encFactory       func(encoder.Config) (encoder.VideoEncoder, error)
	opusInstances    []*fakeOpus
	captureStartedCh chan struct{}
}

func (b *fakeBackend) ProbePermissions() (permissions.Status, error) {
	return permissions.Status{
		ScreenRecording: permissions.StateGranted,
		Accessibility:   permissions.StateGranted,
	}, nil
}

func (b *fakeBackend) ListDisplays() ([]capture.DisplayInfo, error) {
	return []capture.DisplayInfo{
		{DisplayID: 1, Name: "Main Display", Width: 1920, Height: 1080, Scale: 2, Primary: true},
	}, nil
}

func (b *fakeBackend) MainDisplayID() uint32 { return 1 }

func (b *fakeBackend) StartCapture(opts capture.Options) (capture.Stream, error) {
	b.mu.Lock()
	hook := b.startHook
	delay := b.startDelay
	b.mu.Unlock()
	if hook != nil {
		return hook(opts)
	}
	if delay > 0 {
		time.Sleep(delay)
	}

	b.mu.Lock()
	b.startAttempts++
	attempt := b.startAttempts
	failUntil := b.failFirstStarts
	b.starts = append(b.starts, opts)
	missing := b.missingWindow
	missingDisp := b.missingDisplay
	ch := b.captureStartedCh
	if (opts.WindowID == 0 || opts.WindowID != missing) && (opts.DisplayID == 0 || opts.DisplayID != missingDisp) {
		b.onFrame = opts.OnFrame
		b.onAlive = opts.OnAlive
	}
	b.mu.Unlock()

	if opts.WindowID != 0 && opts.WindowID == missing {
		return nil, capture.ErrSourceNotFound
	}
	if opts.DisplayID != 0 && opts.DisplayID == missingDisp {
		return nil, capture.ErrSourceNotFound
	}
	if attempt <= failUntil {
		return nil, errors.New("transient display sleep error")
	}
	if ch != nil {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	return &fakeStream{w: 1280, h: 720, audio: opts.Audio, onStop: opts.OnStop}, nil
}

func (b *fakeBackend) NewEncoder(cfg encoder.Config) (encoder.VideoEncoder, error) {
	b.mu.Lock()
	b.newEncCalls++
	err := b.newEncErr
	factory := b.encFactory
	b.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if factory != nil {
		return factory(cfg)
	}
	return &fakeEncoder{}, nil
}

func (b *fakeBackend) NewOpus(_ int) (audio.Encoder, error) {
	op := &fakeOpus{}
	b.mu.Lock()
	b.opusInstances = append(b.opusInstances, op)
	b.mu.Unlock()
	return op, nil
}

func (b *fakeBackend) emitFrame() {
	b.mu.Lock()
	fn := b.onFrame
	b.mu.Unlock()
	if fn != nil {
		fn(&fakeFrame{w: 1280, h: 720})
	}
}

func (b *fakeBackend) emitAlive() {
	b.mu.Lock()
	fn := b.onAlive
	b.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func newLoopbackPair(t *testing.T) (net.Conn, net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	defer ln.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		c, err := ln.Accept()
		if err == nil {
			accepted <- c
		}
	}()
	client, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("net.Dial: %v", err)
	}
	server := <-accepted
	return server, client
}

func TestHostHandshakeStatusFallbackJPEGUnlockAndWindowFallback(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	capStarted := make(chan struct{}, 4)
	backend := &fakeBackend{
		missingWindow:    9999,
		startDelay:       120 * time.Millisecond, // verify initial status arrives BEFORE slow StartCapture
		captureStartedCh: capStarted,
	}
	h := New(clientConn, Config{
		Token:         "secret-256-bit-token",
		Version:       "0.18.0-test",
		Backend:       backend,
		PulseInterval: 40 * time.Millisecond,
		StatsInterval: 80 * time.Millisecond,
		JPEGInterval:  10 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- h.Run(ctx)
	}()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	// 1. First frame must be hello with matching token.
	t0 := time.Now()
	fHello, err := rd.ReadFrame()
	if err != nil || fHello.Kind != ipc.FrameKindJSON {
		t.Fatalf("expected hello JSON frame, err=%v", err)
	}
	var hello ipc.HelloMessage
	if err := json.Unmarshal(fHello.Payload, &hello); err != nil {
		t.Fatalf("unmarshal hello: %v", err)
	}
	if hello.Type != "hello" || hello.Token != "secret-256-bit-token" {
		t.Fatalf("unexpected hello: %+v", hello)
	}

	// 2. Second frame must be initial status emitted BEFORE slow StartCapture finishes.
	fStatus, err := rd.ReadFrame()
	if err != nil || fStatus.Kind != ipc.FrameKindJSON {
		t.Fatalf("expected status JSON frame, err=%v", err)
	}
	if elapsed := time.Since(t0); elapsed >= 100*time.Millisecond {
		t.Fatalf("initial status blocked on StartCapture (%v >= 100ms)", elapsed)
	}
	var env struct {
		Type    string            `json:"type"`
		Message ipc.StatusMessage `json:"message"`
	}
	if err := json.Unmarshal(fStatus.Payload, &env); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	wantPrivState := "unsupported"
	if privacy.Available() {
		wantPrivState = "off"
	}
	if env.Message.Type != "status" || env.Message.PhoneDisplay.Active ||
		env.Message.PhoneDisplay.Supported != vdisplay.Available() ||
		env.Message.PrivacyScreen.Supported != privacy.Available() ||
		env.Message.PrivacyScreen.State != wantPrivState {
		t.Fatalf("unexpected initial status: %+v", env.Message)
	}

	// Wait for async StartCapture to finish, then emit a frame -> binary JPEG fallback.
	select {
	case <-capStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async StartCapture")
	}

	backend.emitFrame()
	gotJPEG := false
	gotPulse := false
	deadline := time.Now().Add(2 * time.Second)
	for (!gotJPEG || !gotPulse) && time.Now().Before(deadline) {
		fr, err := rd.ReadFrame()
		if err != nil {
			t.Fatalf("ReadFrame while waiting for JPEG/pulse: %v", err)
		}
		if fr.Kind == ipc.FrameKindBinary {
			seq, w, ht, jpg, err := ipc.DecodeBinaryJPEGFrame(fr.Payload)
			if err != nil {
				t.Fatalf("DecodeBinaryJPEGFrame: %v", err)
			}
			if seq >= 1 && w == 1280 && ht == 720 && len(jpg) == len(minimalJPEG) {
				gotJPEG = true
			}
		} else if strings.Contains(string(fr.Payload), `"type":"pulse"`) {
			gotPulse = true
		}
	}
	if !gotJPEG || !gotPulse {
		t.Fatalf("expected both JPEG (%v) and pulse (%v)", gotJPEG, gotPulse)
	}

	// 4. Send unlock command without Controller -> must return control_helper_unavailable without echoing secret.
	canary := "SuperSecretCanary!99"
	if err := wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v-1",
		Message:  json.RawMessage(`{"type":"unlock","password":"` + canary + `"}`),
	}); err != nil {
		t.Fatalf("send unlock cmd: %v", err)
	}

	gotUnlock := false
	unlockDeadline := time.Now().Add(2 * time.Second)
	for !gotUnlock && time.Now().Before(unlockDeadline) {
		fr, err := rd.ReadFrame()
		if err != nil {
			t.Fatalf("ReadFrame waiting unlock_result: %v", err)
		}
		if fr.Kind == ipc.FrameKindJSON {
			text := string(fr.Payload)
			if strings.Contains(text, canary) {
				t.Fatalf("unlock password leaked in IPC payload: %s", text)
			}
			if strings.Contains(text, `"type":"unlock_result"`) && strings.Contains(text, `"control_helper_unavailable"`) {
				gotUnlock = true
			}
		}
	}
	if !gotUnlock {
		t.Fatal("did not receive unlock_result error")
	}

	// 5. Select missing window -> falls back to main display (mode="display", displayId=1).
	if err := wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v-1",
		Message:  json.RawMessage(`{"type":"select_window","windowId":9999}`),
	}); err != nil {
		t.Fatalf("send select_window: %v", err)
	}
	gotFallbackStatus := false
	fallbackDeadline := time.Now().Add(2 * time.Second)
	for !gotFallbackStatus && time.Now().Before(fallbackDeadline) {
		fr, err := rd.ReadFrame()
		if err != nil {
			t.Fatalf("ReadFrame waiting fallback status: %v", err)
		}
		if fr.Kind == ipc.FrameKindJSON && strings.Contains(string(fr.Payload), `"type":"status"`) {
			var stEnv struct {
				Message ipc.StatusMessage `json:"message"`
			}
			if json.Unmarshal(fr.Payload, &stEnv) == nil && stEnv.Message.Mode == "display" && stEnv.Message.DisplayID == 1 {
				gotFallbackStatus = true
			}
		}
	}
	if !gotFallbackStatus {
		t.Fatal("expected fallback to main display when selected window is missing")
	}

	// 6. Shutdown cleanly within 500ms.
	if err := wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"}); err != nil {
		t.Fatalf("send shutdown: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Host.Run returned error on shutdown: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Host.Run did not shut down within 500ms")
	}
}

func TestHostIdleAliveAvoidsRebuildAndRecoversFromTransientStartCaptureFailure(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	capStarted := make(chan struct{}, 4)
	backend := &fakeBackend{
		failFirstStarts:  1, // first StartCapture fails transiently, watchdog must recover automatically
		captureStartedCh: capStarted,
	}
	h := New(clientConn, Config{
		Token:           "watchdog-test-token",
		Version:         "0.18.0-test",
		Backend:         backend,
		PulseInterval:   500 * time.Millisecond,
		StatsInterval:   500 * time.Millisecond,
		WatchdogCheck:   15 * time.Millisecond,
		StallAfter:      45 * time.Millisecond,
		WatchdogCoolOff: 30 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- h.Run(ctx)
	}()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	// Drain messages in background and record status errors.
	var errStatusSeen atomic.Bool
	go func() {
		for {
			fr, err := rd.ReadFrame()
			if err != nil {
				return
			}
			if fr.Kind == ipc.FrameKindJSON && strings.Contains(string(fr.Payload), "transient display sleep error") {
				errStatusSeen.Store(true)
			}
		}
	}()

	// Watchdog must automatically recover after first transient StartCapture failure.
	select {
	case <-capStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("watchdog failed to recover from transient StartCapture error")
	}
	if !errStatusSeen.Load() {
		t.Fatal("expected status message carrying transient StartCapture error")
	}

	// Keep emitting OnAlive (simulating SCFrameStatusIdle on a static desktop) for 120ms (> 2x StallAfter).
	// Watchdog must NOT trigger rebuilds while OnAlive keeps arriving, and totalFrames must stay 0.
	restartsBefore := h.watchdog.Restarts()
	stopAlive := time.Now().Add(120 * time.Millisecond)
	for time.Now().Before(stopAlive) {
		backend.emitAlive()
		time.Sleep(15 * time.Millisecond)
	}
	if h.watchdog.Restarts() != restartsBefore {
		t.Fatalf("expected 0 watchdog restarts during idle OnAlive ticks, got +%d", h.watchdog.Restarts()-restartsBefore)
	}
	if h.totalFrames.Load() != 0 {
		t.Fatalf("expected OnAlive not to inflate totalFrames, got %d", h.totalFrames.Load())
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Host.Run did not exit cleanly")
	}
}

func TestHostMultipleViewersIsolatedRTCSessions(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{}
	h := New(clientConn, Config{
		Token:         "multi-viewer-token",
		Version:       "0.18.0-test",
		Backend:       backend,
		PulseInterval: 500 * time.Millisecond,
		StatsInterval: 500 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- h.Run(ctx)
	}()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	// Drain hello + initial status.
	for i := 0; i < 2; i++ {
		if _, err := rd.ReadFrame(); err != nil {
			t.Fatalf("drain frame %d: %v", i, err)
		}
	}

	// Viewer A starts RTC, then Viewer B starts RTC.
	for _, vid := range []string{"viewer-a", "viewer-b"} {
		if err := wr.WriteJSON(ipc.AdapterEnvelope{
			Type:     "cmd",
			ViewerID: vid,
			Message:  json.RawMessage(`{"type":"rtc_start","audio":false,"codecs":["h264_high"]}`),
		}); err != nil {
			t.Fatalf("send rtc_start for %s: %v", vid, err)
		}
	}

	offers := map[string]bool{}
	deadline := time.Now().Add(3 * time.Second)
	for len(offers) < 2 && time.Now().Before(deadline) {
		fr, err := rd.ReadFrame()
		if err != nil {
			t.Fatalf("ReadFrame waiting offers: %v", err)
		}
		if fr.Kind != ipc.FrameKindJSON {
			continue
		}
		var env struct {
			TargetViewerID string `json:"targetViewerId"`
			Message        struct {
				Type string `json:"type"`
			} `json:"message"`
		}
		if json.Unmarshal(fr.Payload, &env) == nil && env.Message.Type == "rtc_offer" {
			offers[env.TargetViewerID] = true
		}
	}
	if !offers["viewer-a"] || !offers["viewer-b"] {
		t.Fatalf("expected isolated rtc_offer for both viewer-a and viewer-b, got %+v", offers)
	}

	if h.getSession("viewer-a") == nil || h.getSession("viewer-b") == nil {
		t.Fatal("expected both viewer-a and viewer-b RTC sessions to remain active")
	}

	// Stopping viewer-b must NOT close viewer-a's session.
	if err := wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "viewer-b",
		Message:  json.RawMessage(`{"type":"rtc_stop"}`),
	}); err != nil {
		t.Fatalf("send rtc_stop for viewer-b: %v", err)
	}

	stopDeadline := time.Now().Add(2 * time.Second)
	for h.getSession("viewer-b") != nil && time.Now().Before(stopDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if h.getSession("viewer-b") != nil {
		t.Fatal("expected viewer-b session to be removed after rtc_stop")
	}
	if h.getSession("viewer-a") == nil {
		t.Fatal("viewer-a session was erroneously closed when viewer-b sent rtc_stop")
	}

	if err := wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"}); err != nil {
		t.Fatalf("send shutdown: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Host.Run error: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Host.Run did not exit within 500ms")
	}
}

func TestHostNewSenderFailureRollsBackOpusAndCaptureMode(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{}
	h := New(clientConn, Config{
		Token:   "rollback-token",
		Version: "0.18.0-test",
		Backend: backend,
		NewSender: func(_ rtc.Options, _ rtc.Handlers) (*rtc.Sender, error) {
			return nil, errors.New("simulated peer connection init failure")
		},
		PulseInterval: 500 * time.Millisecond,
		StatsInterval: 500 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- h.Run(ctx)
	}()

	rd := ipc.NewReader(serverConn)
	wr := ipc.NewWriter(serverConn)

	// Drain hello + initial status.
	for i := 0; i < 2; i++ {
		if _, err := rd.ReadFrame(); err != nil {
			t.Fatalf("drain frame %d: %v", i, err)
		}
	}

	// Request audio:true + hevc444:true, then fail NewSender.
	if err := wr.WriteJSON(ipc.AdapterEnvelope{
		Type:     "cmd",
		ViewerID: "v-fail",
		Message:  json.RawMessage(`{"type":"rtc_start","audio":true,"hevc444":true,"codecs":["h265_444"]}`),
	}); err != nil {
		t.Fatalf("send rtc_start: %v", err)
	}

	gotFailed := false
	deadline := time.Now().Add(2 * time.Second)
	for !gotFailed && time.Now().Before(deadline) {
		fr, err := rd.ReadFrame()
		if err != nil {
			t.Fatalf("ReadFrame: %v", err)
		}
		if fr.Kind == ipc.FrameKindJSON && strings.Contains(string(fr.Payload), `"state":"failed"`) {
			gotFailed = true
		}
	}
	if !gotFailed {
		t.Fatal("expected rtc failed message when NewSender fails")
	}

	h.mu.Lock()
	opusNil := h.opus == nil
	audioOff := !h.streamAudio
	pix420 := h.streamPixFmt == capture.Pix420v
	h.mu.Unlock()
	if !opusNil || !audioOff || !pix420 {
		t.Fatalf("expected rollback to clear opus (%v), streamAudio=false (%v), Pix420v (%v)", opusNil, audioOff, pix420)
	}
	backend.mu.Lock()
	opusCount := len(backend.opusInstances)
	closedCount := int32(0)
	if opusCount > 0 {
		closedCount = backend.opusInstances[0].closed.Load()
	}
	backend.mu.Unlock()
	if opusCount != 1 || closedCount != 1 {
		t.Fatalf("expected created Opus encoder to be closed once on rollback (count=%d closed=%d)", opusCount, closedCount)
	}

	_ = wr.WriteJSON(ipc.AdapterEnvelope{Type: "shutdown"})
	<-done
}

func TestHostEncoderClosedSkipsRebuildAndNewEncoderFailureBacksOff(t *testing.T) {
	serverConn, clientConn := newLoopbackPair(t)
	defer serverConn.Close()
	defer clientConn.Close()

	backend := &fakeBackend{
		newEncErr: errors.New("vt session denied"),
	}
	h := New(clientConn, Config{
		Token:         "enc-guard-token",
		Version:       "0.18.0-test",
		Backend:       backend,
		PulseInterval: 500 * time.Millisecond,
		StatsInterval: 500 * time.Millisecond,
	})
	defer h.Close()

	// Create a real connected loopback sender pair so s.Connected() is true.
	offerCh := make(chan string, 1)
	connectedCh := make(chan struct{}, 1)
	var iceMu sync.Mutex
	var sICE []webrtc.ICECandidateInit
	sender, err := rtc.NewSender(rtc.Options{StartBitrate: 4_000_000, MaxBitrate: 12_000_000}, rtc.Handlers{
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
		t.Fatalf("rtc.NewSender: %v", err)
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
			goto ready
		case <-time.After(20 * time.Millisecond):
			if time.Now().After(connDeadline) {
				t.Fatal("timed out waiting for loopback sender connected")
			}
		}
	}

ready:
	rd := ipc.NewReader(serverConn)
	sess := &viewerSession{
		viewerID:  "v-enc",
		sender:    sender,
		codecMode: encoder.CodecH264High,
		targetFPS: 30,
	}

	// Path B: NewEncoder failure emits rtc failed and backs off (5 calls -> only 1 NewEncoder call).
	now := time.Now()
	for i := 0; i < 5; i++ {
		h.encodeFrameForSession(sess, &fakeFrame{w: 1280, h: 720}, 1280, 720, now.Add(time.Duration(i)*16*time.Millisecond))
	}
	backend.mu.Lock()
	calls := backend.newEncCalls
	backend.mu.Unlock()
	if calls != 1 {
		t.Fatalf("expected NewEncoder backoff to prevent 60Hz spin (want 1 call, got %d)", calls)
	}
	fr, err := rd.ReadFrame()
	if err != nil || !strings.Contains(string(fr.Payload), "encoder_init_failed") {
		t.Fatalf("expected rtc failed message with encoder_init_failed, err=%v payload=%s", err, string(fr.Payload))
	}

	// Path A: ErrEncoderClosed during concurrent teardown must NOT trigger host capture rebuild.
	closedEnc := &fakeEncoder{encodeErr: encoder.ErrEncoderClosed}
	sess.mu.Lock()
	sess.enc = closedEnc
	sess.encW = 1280
	sess.encH = 720
	sess.encMode = sender.BoundMode()
	sess.encStart = now
	sess.mu.Unlock()

	h.encodeFrameForSession(sess, &fakeFrame{w: 1280, h: 720}, 1280, 720, now.Add(20*time.Millisecond))
	if h.rebuildScheduled.Load() {
		t.Fatal("ErrEncoderClosed must NOT schedule host-wide capture rebuild")
	}
}
