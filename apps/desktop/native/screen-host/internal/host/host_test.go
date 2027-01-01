package host

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/audio"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/encoder"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/permissions"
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
	w, h   int
	audio  bool
	onStop func(error)
}

func (s *fakeStream) Size() (int, int)               { return s.w, s.h }
func (s *fakeStream) AudioActive() bool              { return s.audio }
func (s *fakeStream) LastSampleAt() time.Time        { return time.Now() }
func (s *fakeStream) Reconfigure(_, _, _ int) error  { return nil }
func (s *fakeStream) Stop()                          {}

type fakeBackend struct {
	mu            sync.Mutex
	onFrame       func(capture.Frame)
	missingWindow uint32
	starts        []capture.Options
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
	b.starts = append(b.starts, opts)
	b.onFrame = opts.OnFrame
	missing := b.missingWindow
	b.mu.Unlock()
	if opts.WindowID != 0 && opts.WindowID == missing {
		return nil, capture.ErrSourceNotFound
	}
	return &fakeStream{w: 1280, h: 720, audio: opts.Audio, onStop: opts.OnStop}, nil
}

func (b *fakeBackend) NewEncoder(_ encoder.Config) (encoder.VideoEncoder, error) {
	return nil, nil
}

func (b *fakeBackend) NewOpus(_ int) (audio.Encoder, error) {
	return nil, audio.ErrOpusUnavailable
}

func (b *fakeBackend) emitFrame() {
	b.mu.Lock()
	fn := b.onFrame
	b.mu.Unlock()
	if fn != nil {
		fn(&fakeFrame{w: 1280, h: 720})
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

	backend := &fakeBackend{missingWindow: 9999}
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

	// 2. Second frame must be initial status with honest unsupported Slice 4 flags.
	fStatus, err := rd.ReadFrame()
	if err != nil || fStatus.Kind != ipc.FrameKindJSON {
		t.Fatalf("expected status JSON frame, err=%v", err)
	}
	var env struct {
		Type    string            `json:"type"`
		Message ipc.StatusMessage `json:"message"`
	}
	if err := json.Unmarshal(fStatus.Payload, &env); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	if env.Message.Type != "status" || env.Message.PhoneDisplay.Supported || env.Message.PrivacyScreen.Supported ||
		env.Message.PrivacyScreen.State != "unsupported" || env.Message.PrivacyScreen.Reason != "not_implemented_yet" {
		t.Fatalf("unexpected initial status: %+v", env.Message)
	}

	// 3. Emit a capture frame before RTC -> host emits 9-byte BE binary JPEG fallback frame.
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

	// 4. Send unlock command -> must return unlock_not_implemented_yet without echoing secret.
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
			if strings.Contains(text, `"type":"unlock_result"`) && strings.Contains(text, `"unlock_not_implemented_yet"`) {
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

	// Both sessions must coexist.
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
