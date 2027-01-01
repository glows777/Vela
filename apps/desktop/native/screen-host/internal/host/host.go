package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/audio"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/control"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/encoder"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/permissions"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/privacy"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/rtc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

// Version is the semantic version reported by --version and hello.
// Overridden at build time via -ldflags -X from apps/desktop/package.json.
var Version = "0.18.0"

// SupportedCodecs returns the codec list supported by this platform/architecture.
func SupportedCodecs() []string {
	if runtime.GOOS == "darwin" {
		if runtime.GOARCH == "arm64" {
			return []string{"h265_444", "h265", "h264_high", "h264_conhigh", "h264_main", "h264_baseline", "jpeg"}
		}
		return []string{"h265", "h264_high", "h264_conhigh", "h264_main", "h264_baseline", "jpeg"}
	}
	return []string{"jpeg"}
}

// Backend abstracts OS capture, video/audio encoding, and permission probing for testing.
type Backend interface {
	ProbePermissions() (permissions.Status, error)
	ListDisplays() ([]capture.DisplayInfo, error)
	MainDisplayID() uint32
	StartCapture(opts capture.Options) (capture.Stream, error)
	NewEncoder(cfg encoder.Config) (encoder.VideoEncoder, error)
	NewOpus(bitrate int) (audio.Encoder, error)
}

type nativeBackend struct{}

func (nativeBackend) ProbePermissions() (permissions.Status, error) { return permissions.Probe() }
func (nativeBackend) ListDisplays() ([]capture.DisplayInfo, error)  { return capture.ListDisplays() }
func (nativeBackend) MainDisplayID() uint32                         { return capture.MainDisplayID() }
func (nativeBackend) StartCapture(opts capture.Options) (capture.Stream, error) {
	return capture.Start(opts)
}
func (nativeBackend) NewEncoder(cfg encoder.Config) (encoder.VideoEncoder, error) {
	return encoder.New(cfg)
}
func (nativeBackend) NewOpus(bitrate int) (audio.Encoder, error) {
	return audio.NewOpusEncoder(bitrate)
}

var errCaptureSuperseded = errors.New("capture restart superseded")

// Config configures a Host session.
type Config struct {
	Token                 string
	Version               string
	Backend               Backend
	Controller            control.Controller
	IsScreenLocked        func() bool
	VirtualDisplay        VirtualDisplayController
	VirtualDisplaySupport *bool
	PrivacyCurtain        PrivacyCurtainController
	PrivacyTTL            time.Duration
	NewSender             func(rtc.Options, rtc.Handlers) (*rtc.Sender, error)
	PulseInterval         time.Duration
	StatsInterval         time.Duration
	JPEGInterval          time.Duration
	ClipboardPollInterval time.Duration
	LockPollInterval      time.Duration
	LockFrameInterval     time.Duration
	WindowsPollInterval   time.Duration
	StallAfter            time.Duration
	WatchdogCheck         time.Duration
	WatchdogCoolOff       time.Duration
}

// viewerSession tracks one viewer's isolated WebRTC sender and encoder state.
type viewerSession struct {
	viewerID      string
	encodeMu      sync.Mutex
	mu            sync.Mutex
	sender        *rtc.Sender
	codecMode     encoder.CodecMode
	hevc444       bool
	audio         bool
	targetFPS     int
	targetBitrate int
	maxBitrate    int
	enc           encoder.VideoEncoder
	encMode       encoder.CodecMode
	encW          int
	encH          int
	encStart      time.Time
	lastEncTS     time.Duration
	encFailUntil  time.Time
	encFailCount  int
	lastCachedIDR time.Time
	forceKey      atomic.Bool
}

func (vs *viewerSession) close() {
	vs.mu.Lock()
	s := vs.sender
	vs.sender = nil
	enc := vs.enc
	vs.enc = nil
	vs.mu.Unlock()
	if s != nil {
		_ = s.Close()
	}
	if enc != nil {
		enc.Close()
	}
}

func (vs *viewerSession) closeEncoder() {
	vs.mu.Lock()
	enc := vs.enc
	vs.enc = nil
	vs.mu.Unlock()
	if enc != nil {
		enc.Close()
	}
}

func (vs *viewerSession) currentEncoder() encoder.VideoEncoder {
	vs.mu.Lock()
	defer vs.mu.Unlock()
	return vs.enc
}

// Host coordinates IPC messaging, ScreenCaptureKit, VideoToolbox, Opus audio,
// per-viewer pion/webrtc/v4 streaming, JPEG fallback frames, HID/window/clipboard/
// lock-screen control via vela-screen-control, and the capture watchdog.
type Host struct {
	cfg            Config
	backend        Backend
	ctrl           control.Controller
	isScreenLocked func() bool
	newSender      func(rtc.Options, rtc.Handlers) (*rtc.Sender, error)
	wr             *ipc.Writer
	rd             *ipc.Reader

	captureOpMu        sync.Mutex
	mu                 sync.Mutex
	closed             bool
	displays           []capture.DisplayInfo
	displayID          uint32
	windowID           uint32
	selectedWindow     *ipc.WindowSummary
	lastWindows        []ipc.WindowSummary
	hasLastWindows     bool
	mode               string
	prevModeBeforeLock string
	locked             bool
	captureGen         uint64
	runCtx             context.Context
	captureCancel      context.CancelFunc
	stream             capture.Stream
	streamPixFmt       uint32
	streamAudio        bool
	targetW            int
	targetH            int
	targetEdge         int
	targetFPS          int
	opus               audio.Encoder
	sessions           map[string]*viewerSession
	lastError          string
	lastJPEGSent       time.Time
	hasScreenPerm      bool
	rebuildScheduled   atomic.Bool

	lastFrameMu sync.Mutex
	lastFrame   capture.Frame

	motionMu      sync.Mutex
	pendingMotion *control.PointerRequest
	motionNotify  chan struct{}
	inputCh       chan queuedInput

	clipMu                 sync.Mutex
	clipInitialized        bool
	clipLastChangeCount    int
	clipLastRemoteSetCount int
	clipLastText           string

	lockStateMu       sync.Mutex
	lockCaptureCancel context.CancelFunc
	lockCaptureWG     *sync.WaitGroup

	vdOpMu            sync.Mutex
	vdMgr             VirtualDisplayController
	vdSupported       bool
	phoneInfo         *vdisplay.Info
	phoneError        string
	prePhoneDisplayID uint32
	vdPreSnapshot     []vdisplay.WindowBounds

	privOpMu sync.Mutex
	privMgr  PrivacyCurtainController

	cmdWG       sync.WaitGroup
	jpegSeq     atomic.Uint32
	pulseSeq    atomic.Uint32
	totalFrames atomic.Uint32
	watchdog    *capture.Watchdog
}

// New constructs a Host over a bidirectional IPC stream.
func New(rw io.ReadWriter, cfg Config) *Host {
	if cfg.Backend == nil {
		cfg.Backend = nativeBackend{}
	}
	if cfg.NewSender == nil {
		cfg.NewSender = rtc.NewSender
	}
	if cfg.Version == "" {
		cfg.Version = Version
	}
	if cfg.PulseInterval <= 0 {
		cfg.PulseInterval = 1 * time.Second
	}
	if cfg.StatsInterval <= 0 {
		cfg.StatsInterval = 2 * time.Second
	}
	if cfg.JPEGInterval <= 0 {
		cfg.JPEGInterval = 250 * time.Millisecond
	}
	if cfg.ClipboardPollInterval <= 0 {
		cfg.ClipboardPollInterval = 750 * time.Millisecond
	}
	if cfg.LockPollInterval <= 0 {
		cfg.LockPollInterval = 500 * time.Millisecond
	}
	if cfg.LockFrameInterval <= 0 {
		cfg.LockFrameInterval = 400 * time.Millisecond
	}
	if cfg.WindowsPollInterval <= 0 {
		cfg.WindowsPollInterval = 2 * time.Second
	}
	if cfg.StallAfter <= 0 {
		cfg.StallAfter = 4 * time.Second
	}
	if cfg.WatchdogCheck <= 0 {
		cfg.WatchdogCheck = 1 * time.Second
	}
	if cfg.WatchdogCoolOff <= 0 {
		cfg.WatchdogCoolOff = 5 * time.Second
	}

	lockProbe := cfg.IsScreenLocked
	if lockProbe == nil {
		if _, isStdio := cfg.Controller.(*control.StdioClient); isStdio {
			lockProbe = privacy.IsScreenLocked
		}
	}

	h := &Host{
		cfg:                cfg,
		backend:            cfg.Backend,
		ctrl:               cfg.Controller,
		isScreenLocked:     lockProbe,
		newSender:          cfg.NewSender,
		wr:                 ipc.NewWriter(rw),
		rd:                 ipc.NewReader(rw),
		mode:               "display",
		prevModeBeforeLock: "display",
		targetFPS:          30,
		streamPixFmt:       capture.Pix420v,
		sessions:           map[string]*viewerSession{},
		motionNotify:       make(chan struct{}, 1),
		inputCh:            make(chan queuedInput, maxInputQueueDepth),
	}
	if cfg.VirtualDisplay != nil {
		h.vdMgr = cfg.VirtualDisplay
		h.vdSupported = true
		if cfg.VirtualDisplaySupport != nil {
			h.vdSupported = *cfg.VirtualDisplaySupport
		}
	} else {
		h.vdSupported = vdisplay.Available()
		if cfg.VirtualDisplaySupport != nil {
			h.vdSupported = *cfg.VirtualDisplaySupport
		}
		h.vdMgr = vdisplay.NewManager(vdisplay.ManagerOptions{
			OnExited: h.onVirtualDisplayExited,
		})
	}
	if cfg.PrivacyCurtain != nil {
		h.privMgr = cfg.PrivacyCurtain
	} else {
		h.privMgr = privacy.NewManager(privacy.ManagerOptions{
			TTL:           cfg.PrivacyTTL,
			OnStateChange: h.onPrivacyStateChanged,
		})
	}
	h.watchdog = capture.NewWatchdog(cfg.WatchdogCheck, cfg.StallAfter, cfg.WatchdogCoolOff, func(_ time.Duration) {
		h.triggerRebuild("watchdog_stall")
	})
	return h
}

// Run executes the authenticated IPC lifecycle until ctx cancels, shutdown is
// received, or the IPC peer disconnects.
func (h *Host) Run(ctx context.Context) error {
	defer h.Close()

	if err := h.wr.WriteJSON(ipc.HelloMessage{
		Type:    "hello",
		Token:   h.cfg.Token,
		Version: h.cfg.Version,
		PID:     os.Getpid(),
	}); err != nil {
		return fmt.Errorf("send hello: %w", err)
	}

	// Probe fast CoreGraphics displays & TCC status (and initial lock state when
	// vela-screen-control is available) and immediately emit initial status
	// BEFORE starting SCStream so slow SCShareableContent/startCapture never
	// triggers the adapter's 5s handshake timeout or JPEG-before-status races.
	canCapture := h.initDisplays()
	initiallyLocked := false
	if h.ctrl != nil || h.isScreenLocked != nil {
		probeCtx, probeCancel := context.WithTimeout(ctx, 2500*time.Millisecond)
		locked, err := h.checkScreenLocked(probeCtx)
		probeCancel()
		if err == nil && locked {
			h.mu.Lock()
			h.locked = true
			h.prevModeBeforeLock = h.mode
			h.mode = "locked"
			h.mu.Unlock()
			initiallyLocked = true
		}
	}
	if err := h.sendStatus(""); err != nil {
		return fmt.Errorf("send initial status: %w", err)
	}

	h.watchdog.Start()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	h.mu.Lock()
	h.runCtx = runCtx
	h.mu.Unlock()

	var wg sync.WaitGroup
	if initiallyLocked {
		h.lockStateMu.Lock()
		h.startLockCaptureLoopLocked(runCtx)
		h.lockStateMu.Unlock()
	} else if canCapture {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if runCtx.Err() != nil {
				return
			}
			_ = h.restartCaptureLocked(false)
		}()
	}

	if h.ctrl != nil {
		wg.Add(4)
		go func() {
			defer wg.Done()
			h.inputLoop(runCtx)
		}()
		go func() {
			defer wg.Done()
			h.clipboardLoop(runCtx)
		}()
		go func() {
			defer wg.Done()
			h.refreshAndBroadcastWindows(runCtx)
		}()
		go func() {
			defer wg.Done()
			h.windowsLoop(runCtx)
		}()
	}
	if h.ctrl != nil || h.isScreenLocked != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.lockLoop(runCtx)
		}()
	}

	wg.Add(2)
	go func() {
		defer wg.Done()
		h.pulseLoop(runCtx)
	}()
	go func() {
		defer wg.Done()
		h.statsLoop(runCtx)
	}()

	errCh := make(chan error, 1)
	go func() {
		errCh <- h.readLoop(runCtx)
	}()

	var runErr error
	select {
	case <-runCtx.Done():
		runErr = nil
	case err := <-errCh:
		if err != nil && !errors.Is(err, io.EOF) {
			runErr = err
		}
	}
	cancel()
	h.lockStateMu.Lock()
	h.stopLockCaptureLoopLocked()
	h.lockStateMu.Unlock()
	h.Close()
	h.cmdWG.Wait()
	wg.Wait()
	return runErr
}

func (h *Host) initDisplays() bool {
	perm, err := h.backend.ProbePermissions()
	hasPerm := err == nil && perm.ScreenRecording == permissions.StateGranted
	displays, dispErr := h.backend.ListDisplays()

	h.mu.Lock()
	defer h.mu.Unlock()
	h.hasScreenPerm = hasPerm
	if dispErr == nil && len(displays) > 0 {
		h.displays = displays
		h.displayID = h.backend.MainDisplayID()
		if h.displayID == 0 {
			h.displayID = displays[0].DisplayID
		}
	}
	if !hasPerm {
		h.lastError = "Screen Recording permission is not granted for vela-screen-host."
	}
	return hasPerm && h.displayID != 0
}

func (h *Host) readLoop(ctx context.Context) error {
	for {
		if ctx.Err() != nil {
			return nil
		}
		frame, err := h.rd.ReadFrame()
		if err != nil {
			return err
		}
		if frame.Kind != ipc.FrameKindJSON {
			continue
		}
		var env ipc.AdapterEnvelope
		if err := json.Unmarshal(frame.Payload, &env); err != nil {
			continue
		}
		switch env.Type {
		case "shutdown":
			return nil
		case "privacy_heartbeat":
			h.handlePrivacyHeartbeat()
		case "cmd":
			h.handleCommand(ctx, env.ViewerID, env.Message, env.Meta)
		}
	}
}

func normalizeViewerID(viewerID string) string {
	if viewerID == "" {
		return "default"
	}
	return viewerID
}

func (h *Host) handleCommand(ctx context.Context, viewerID string, raw json.RawMessage, meta *ipc.CommandMeta) {
	var probe ipc.ViewerTypeProbe
	if err := json.Unmarshal(raw, &probe); err != nil {
		return
	}
	switch probe.Type {
	case "select_display":
		var cmd ipc.SelectDisplayCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleSelectDisplay(cmd.DisplayID)
		}
	case "select_window":
		var cmd ipc.SelectWindowCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleSelectWindow(ctx, cmd.WindowID)
		}
	case "focus_window", "close_window", "focus_previous":
		h.enqueueInput(viewerID, raw)
	case "pointer":
		if meta != nil && meta.Channel == "motion" {
			h.enqueueMotion(raw)
		} else {
			h.enqueueInput(viewerID, raw)
		}
	case "scroll", "scroll_to", "text", "key", "clipboard":
		h.enqueueInput(viewerID, raw)
	case "rtc_start":
		var cmd ipc.RtcStartCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleRTCStart(viewerID, cmd, meta)
		}
	case "rtc_answer":
		var cmd ipc.RtcAnswerCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleRTCAnswer(viewerID, cmd.SDP)
		}
	case "rtc_ice":
		var cmd ipc.RtcIceMessage
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleRTCICE(viewerID, cmd)
		}
	case "rtc_quality":
		var cmd ipc.RtcQualityCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.handleRTCQuality(viewerID, cmd, meta)
		}
	case "rtc_stop":
		h.handleRTCStop(viewerID)
	case "unlock":
		rawCopy := append(json.RawMessage(nil), raw...)
		h.cmdWG.Add(1)
		go func() {
			defer h.cmdWG.Done()
			h.handleUnlock(ctx, viewerID, rawCopy)
		}()
	case "lock":
		// Synchronous so an immediately following `shutdown` (auto-relock on last viewer leave)
		// never races ahead of SACLockScreenImmediate.
		h.handleLockNow(ctx)
	case "phone_display":
		var cmd ipc.PhoneDisplayCommand
		if json.Unmarshal(raw, &cmd) == nil {
			h.cmdWG.Add(1)
			go func() {
				defer h.cmdWG.Done()
				h.handlePhoneDisplay(ctx, viewerID, cmd)
			}()
		}
	case "privacy_screen":
		var cmd ipc.PrivacyScreenCommand
		if json.Unmarshal(raw, &cmd) == nil {
			if meta != nil && meta.PrivacyHeartbeat {
				h.handlePrivacyHeartbeat()
			} else {
				h.cmdWG.Add(1)
				go func() {
					defer h.cmdWG.Done()
					h.handlePrivacyScreen(ctx, viewerID, cmd, meta)
				}()
			}
		}
	}
}

func (h *Host) cancelCaptureStartLocked() {
	if h.captureCancel != nil {
		h.captureCancel()
		h.captureCancel = nil
	}
}

// recomputeTargetSizeForCurrentSourceLocked recalculates cached capture
// dimensions for the newly selected display, phone display, or window so
// switching between landscape/portrait displays or single windows never bakes
// black bars or breaks normalized (0..1) coordinate mapping.
func (h *Host) recomputeTargetSizeForCurrentSourceLocked() {
	h.captureGen++
	h.cancelCaptureStartLocked()
	if h.windowID != 0 {
		h.targetW = 0
		h.targetH = 0
		return
	}

	var srcW, srcH float64
	if h.phoneInfo != nil && h.phoneInfo.DisplayID == h.displayID {
		scale := h.phoneInfo.Scale
		if scale <= 0 {
			scale = 1
		}
		srcW = h.phoneInfo.Width * scale
		srcH = h.phoneInfo.Height * scale
	} else {
		for _, d := range h.displays {
			if d.DisplayID == h.displayID {
				scale := d.Scale
				if scale <= 0 {
					scale = 1
				}
				srcW = float64(d.Width) * scale
				srcH = float64(d.Height) * scale
				break
			}
		}
	}

	if srcW < 2 || srcH < 2 {
		h.targetW = 0
		h.targetH = 0
		return
	}

	// Orientation flip (e.g. landscape Mac -> portrait Fit to Phone): drop the
	// old orientation's fitted viewer edge so the new source is not crushed until
	// the viewer lays out the new aspect ratio and sends rtc_quality.
	if h.targetW > 0 && h.targetH > 0 && (srcW > srcH) != (h.targetW > h.targetH) {
		h.targetEdge = 0
		h.targetW = 0
		h.targetH = 0
		return
	}

	edge := h.targetEdge
	if edge <= 0 && h.targetW > 0 && h.targetH > 0 {
		edge = max(h.targetW, h.targetH)
	}
	if edge > 0 {
		h.targetW, h.targetH = capture.FitCaptureSize(srcW, srcH, edge, edge)
	} else {
		h.targetW = 0
		h.targetH = 0
	}
}

func (h *Host) handleSelectDisplay(displayID uint32) {
	h.mu.Lock()
	if displayID == 0 {
		displayID = h.backend.MainDisplayID()
	}
	h.displayID = displayID
	h.windowID = 0
	h.selectedWindow = nil
	nextMode := "display"
	if h.phoneInfo != nil && h.phoneInfo.DisplayID == displayID {
		nextMode = "phone"
	}
	if h.locked {
		h.prevModeBeforeLock = nextMode
	} else {
		h.mode = nextMode
	}
	h.lastError = ""
	h.recomputeTargetSizeForCurrentSourceLocked()
	hasPerm := h.hasScreenPerm
	locked := h.locked
	h.mu.Unlock()

	if hasPerm && !locked {
		_ = h.restartCaptureLocked(false)
	}
	_ = h.sendStatus("")
}

func (h *Host) handleSelectWindow(ctx context.Context, windowID *uint32) {
	if windowID == nil || *windowID == 0 {
		h.handleSelectDisplay(h.backend.MainDisplayID())
		h.refreshAndBroadcastWindows(ctx)
		return
	}
	h.mu.Lock()
	h.windowID = *windowID
	if h.locked {
		h.prevModeBeforeLock = "window"
	} else {
		h.mode = "window"
	}
	h.lastError = ""
	h.recomputeTargetSizeForCurrentSourceLocked()
	hasPerm := h.hasScreenPerm
	locked := h.locked
	h.mu.Unlock()

	if !hasPerm || locked {
		h.refreshAndBroadcastWindows(ctx)
		_ = h.sendStatus("")
		return
	}
	if err := h.restartCaptureLocked(false); err != nil && !errors.Is(err, errCaptureSuperseded) {
		// Window missing/closed -> automatically fall back to main display.
		h.mu.Lock()
		h.windowID = 0
		h.selectedWindow = nil
		h.mode = "display"
		h.displayID = h.backend.MainDisplayID()
		if h.displayID == 0 && len(h.displays) > 0 {
			h.displayID = h.displays[0].DisplayID
		}
		h.lastError = ""
		h.recomputeTargetSizeForCurrentSourceLocked()
		h.mu.Unlock()
		_ = h.restartCaptureLocked(false)
	}
	h.refreshAndBroadcastWindows(ctx)
	_ = h.sendStatus("")
}

// syncCaptureRequirementsLocked reconciles shared SCStream pixel format, audio
// capture, and Opus encoder against the union of all active viewer sessions.
// Callers MUST close any returned staleOpus AFTER releasing h.mu.
func (h *Host) syncCaptureRequirementsLocked(targetW, targetH, targetFPS int) (needRestart bool, reconfigW, reconfigH, reconfigFPS int, staleOpus audio.Encoder) {
	anyAudio := false
	anyHEVC444 := false
	maxFPS := targetFPS
	for _, sess := range h.sessions {
		if sess.audio {
			anyAudio = true
		}
		if sess.hevc444 {
			anyHEVC444 = true
		}
		if sess.targetFPS > maxFPS {
			maxFPS = sess.targetFPS
		}
	}
	if maxFPS <= 0 {
		maxFPS = 30
	}

	wantPix := capture.Pix420v
	if anyHEVC444 {
		wantPix = capture.PixBGRA
	}

	if anyAudio && h.opus == nil {
		if op, err := h.backend.NewOpus(audio.DefaultBitrate); err == nil {
			h.opus = op
		}
	} else if !anyAudio && h.opus != nil {
		staleOpus = h.opus
		h.opus = nil
	}

	if targetW > 0 && targetH > 0 {
		h.targetW = targetW
		h.targetH = targetH
		h.targetEdge = max(targetW, targetH)
	}
	h.targetFPS = maxFPS

	needRestart = h.stream == nil || h.streamPixFmt != wantPix || h.streamAudio != anyAudio
	if needRestart {
		h.captureGen++
		h.cancelCaptureStartLocked()
	}
	h.streamPixFmt = wantPix
	h.streamAudio = anyAudio
	return needRestart, h.targetW, h.targetH, h.targetFPS, staleOpus
}

func (h *Host) handleRTCStart(viewerID string, cmd ipc.RtcStartCommand, meta *ipc.CommandMeta) {
	key := normalizeViewerID(viewerID)
	hevc444 := cmd.Hevc444
	preferHEVC := cmd.Hevc444
	preferConHigh := false
	startBps := 4_000_000
	maxBps := 12_000_000
	minBps := 1_000_000
	fps := 30
	targetW, targetH := 0, 0
	hold := false

	if meta != nil && meta.Limits != nil {
		if meta.Limits.Width > 0 && meta.Limits.Height > 0 {
			targetW = meta.Limits.Width &^ 1
			targetH = meta.Limits.Height &^ 1
		}
		if meta.Limits.FPS > 0 {
			fps = meta.Limits.FPS
		}
		if meta.Limits.StartBitrate > 0 {
			startBps = meta.Limits.StartBitrate
		}
		if meta.Limits.MaxBitrate > 0 {
			maxBps = meta.Limits.MaxBitrate
		}
		if meta.Limits.MinBitrate > 0 {
			minBps = meta.Limits.MinBitrate
		}
		hold = meta.Limits.Hold
	}
	if meta != nil && meta.CodecPlan != nil {
		sel := meta.CodecPlan.Selected
		if sel.OutOfBandHevc444 || sel.Codec == "h265_444" {
			hevc444 = true
			preferHEVC = true
		} else if sel.Codec == "h265" {
			preferHEVC = true
			hevc444 = false
		} else if sel.Codec == "h264_conhigh" {
			preferConHigh = true
			preferHEVC = false
			hevc444 = false
		} else {
			preferHEVC = false
			hevc444 = false
		}
	} else if len(cmd.Codecs) > 0 {
		for _, c := range cmd.Codecs {
			if c == "h265_444" && cmd.Hevc444 {
				hevc444 = true
				preferHEVC = true
				break
			}
			if c == "h265" {
				preferHEVC = true
				break
			}
			if c == "h264_conhigh" {
				preferConHigh = true
				break
			}
			if c == "h264_high" {
				break
			}
		}
	}

	// Only enable HEVC 4:4:4 on Apple Silicon macOS (darwin/arm64).
	if hevc444 && (runtime.GOOS != "darwin" || runtime.GOARCH != "arm64") {
		hevc444 = false
	}

	var offeredCodec string
	switch {
	case hevc444:
		offeredCodec = string(encoder.CodecHEVC444)
	case preferHEVC:
		offeredCodec = string(encoder.CodecHEVC420)
	case preferConHigh:
		offeredCodec = string(encoder.CodecH264ConHigh)
	default:
		offeredCodec = string(encoder.CodecH264High)
	}

	sess := &viewerSession{
		viewerID:      viewerID,
		codecMode:     encoder.CodecMode(offeredCodec),
		hevc444:       hevc444,
		audio:         cmd.Audio,
		targetFPS:     fps,
		targetBitrate: startBps,
		maxBitrate:    maxBps,
	}

	// Replace only this viewer's prior session; leave other viewers' sessions intact.
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	prevSess := h.sessions[key]
	h.sessions[key] = sess
	needRestart, rw, rh, rfps, staleOpus := h.syncCaptureRequirementsLocked(targetW, targetH, fps)
	hasPerm := h.hasScreenPerm
	locked := h.locked
	st := h.stream
	h.mu.Unlock()

	if prevSess != nil {
		prevSess.close()
	}
	if staleOpus != nil {
		staleOpus.Close()
	}

	if hasPerm && !locked {
		if needRestart {
			_ = h.restartCaptureLocked(false)
		} else if st != nil && rw > 0 && rh > 0 {
			_ = st.Reconfigure(rw, rh, rfps)
		}
	}

	sender, err := h.newSender(rtc.Options{
		Audio:         cmd.Audio,
		PreferHEVC:    preferHEVC,
		HEVC444:       hevc444,
		PreferConHigh: preferConHigh,
		StartBitrate:  startBps,
		MaxBitrate:    maxBps,
		MinBitrate:    minBps,
		Hold:          hold,
	}, rtc.Handlers{
		OnOffer: func(sdp string) {
			_ = h.sendHostMessage(viewerID, ipc.RtcOfferMessage{
				Type:            "rtc_offer",
				SDP:             sdp,
				Codec:           offeredCodec,
				Hevc444:         hevc444,
				MotionChannelID: rtc.MotionChannelID,
			})
		},
		OnICE: func(c webrtc.ICECandidateInit) {
			_ = h.sendHostMessage(viewerID, ipc.RtcIceMessage{
				Type:          "rtc_ice",
				Candidate:     c.Candidate,
				SDPMid:        c.SDPMid,
				SDPMLineIndex: c.SDPMLineIndex,
			})
		},
		OnState: func(state string) {
			sess.mu.Lock()
			codec := string(sess.codecMode)
			sess.mu.Unlock()
			_ = h.sendHostMessage(viewerID, ipc.RtcStateMessage{
				Type:  "rtc",
				State: state,
				Codec: codec,
			})
			if state == "connected" {
				go h.reencodeCachedFrameForSession(sess, true)
			}
		},
		OnCodecBound: func(mode encoder.CodecMode, _ string, _ string) {
			sess.mu.Lock()
			sess.codecMode = mode
			sess.encFailCount = 0
			sess.encFailUntil = time.Time{}
			oldEnc := sess.enc
			if oldEnc != nil && sess.encMode != mode {
				sess.enc = nil
			} else {
				oldEnc = nil
			}
			sess.mu.Unlock()
			if oldEnc != nil {
				oldEnc.Close()
			}
			sess.forceKey.Store(true)
			go h.reencodeCachedFrameForSession(sess, false)
		},
		OnTargetBitrate: func(bps int) {
			sess.mu.Lock()
			sess.targetBitrate = bps
			enc := sess.enc
			sess.mu.Unlock()
			if enc != nil {
				enc.SetBitrate(bps)
			}
		},
		OnPLI: func() {
			sess.forceKey.Store(true)
			go h.reencodeCachedFrameForSession(sess, true)
		},
		OnMotion: func(raw []byte) {
			h.onMotionDataChannel(raw)
		},
		OnInput: func(raw []byte) {
			h.onInputDataChannel(viewerID, raw)
		},
	})
	if err != nil {
		// Roll back session & reclaim any audio/Opus/BGRA capture upgrades cleanly.
		h.mu.Lock()
		var rollbackOpus audio.Encoder
		var rollbackRestart bool
		if h.sessions[key] == sess {
			delete(h.sessions, key)
			rollbackRestart, _, _, _, rollbackOpus = h.syncCaptureRequirementsLocked(0, 0, 0)
		}
		hasPermNow := h.hasScreenPerm && !h.closed
		h.mu.Unlock()

		if rollbackOpus != nil {
			rollbackOpus.Close()
		}
		if hasPermNow && rollbackRestart {
			_ = h.restartCaptureLocked(false)
		}
		_ = h.sendHostMessage(viewerID, ipc.RtcStateMessage{
			Type:   "rtc",
			State:  "failed",
			Reason: err.Error(),
		})
		return
	}

	h.mu.Lock()
	if h.closed || h.sessions[key] != sess {
		h.mu.Unlock()
		_ = sender.Close()
		return
	}
	sess.mu.Lock()
	sess.sender = sender
	sess.codecMode = sender.BoundMode()
	connectedNow := sender.Connected()
	sess.mu.Unlock()
	h.mu.Unlock()

	if connectedNow {
		go h.reencodeCachedFrameForSession(sess, true)
	}
}

func (h *Host) getSession(viewerID string) *viewerSession {
	key := normalizeViewerID(viewerID)
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sessions[key]
}

func (h *Host) handleRTCAnswer(viewerID string, sdp string) {
	sess := h.getSession(viewerID)
	if sess == nil {
		return
	}
	sess.mu.Lock()
	s := sess.sender
	sess.mu.Unlock()
	if s != nil {
		_ = s.SetAnswer(sdp)
	}
}

func (h *Host) handleRTCICE(viewerID string, cmd ipc.RtcIceMessage) {
	sess := h.getSession(viewerID)
	if sess == nil {
		return
	}
	sess.mu.Lock()
	s := sess.sender
	sess.mu.Unlock()
	if s != nil {
		_ = s.AddICE(webrtc.ICECandidateInit{
			Candidate:     cmd.Candidate,
			SDPMid:        cmd.SDPMid,
			SDPMLineIndex: cmd.SDPMLineIndex,
		})
	}
}

func (h *Host) handleRTCQuality(viewerID string, cmd ipc.RtcQualityCommand, meta *ipc.CommandMeta) {
	sess := h.getSession(viewerID)
	if sess == nil {
		return
	}

	sess.mu.Lock()
	s := sess.sender
	enc := sess.enc
	prevFPS := sess.targetFPS
	fps := sess.targetFPS
	minBps, maxBps, hold := 1_000_000, sess.maxBitrate, false
	w, ht := 0, 0
	if meta != nil && meta.Limits != nil {
		if meta.Limits.Width > 0 && meta.Limits.Height > 0 {
			w = meta.Limits.Width &^ 1
			ht = meta.Limits.Height &^ 1
		}
		if meta.Limits.FPS > 0 {
			fps = meta.Limits.FPS
		}
		if meta.Limits.MinBitrate > 0 {
			minBps = meta.Limits.MinBitrate
		}
		if meta.Limits.MaxBitrate > 0 {
			maxBps = meta.Limits.MaxBitrate
		}
		hold = meta.Limits.Hold
	} else if cmd.Background != nil && *cmd.Background {
		fps = 5
	}
	sess.targetFPS = fps
	sess.maxBitrate = maxBps
	sess.mu.Unlock()

	h.mu.Lock()
	_, rw, rh, rfps, staleOpus := h.syncCaptureRequirementsLocked(w, ht, fps)
	st := h.stream
	h.mu.Unlock()
	if staleOpus != nil {
		staleOpus.Close()
	}

	if st != nil {
		_ = st.Reconfigure(rw, rh, rfps)
	}
	if s != nil {
		newBps := s.UpdateLimits(minBps, maxBps, hold)
		sess.mu.Lock()
		sess.targetBitrate = newBps
		enc = sess.enc
		sess.mu.Unlock()
		if enc != nil {
			enc.SetBitrate(newBps)
			if fps != prevFPS {
				enc.SetFrameRate(fps)
			}
		}
	} else if enc != nil && fps != prevFPS {
		enc.SetFrameRate(fps)
	}
}

func (h *Host) handleRTCStop(viewerID string) {
	key := normalizeViewerID(viewerID)
	h.mu.Lock()
	sess := h.sessions[key]
	if sess != nil {
		delete(h.sessions, key)
	}
	needRestart, _, _, _, staleOpus := h.syncCaptureRequirementsLocked(0, 0, 0)
	hasPerm := h.hasScreenPerm
	locked := h.locked
	h.mu.Unlock()

	if sess != nil {
		sess.close()
	}
	if staleOpus != nil {
		staleOpus.Close()
	}
	if hasPerm && !locked && needRestart {
		_ = h.restartCaptureLocked(false)
	}
}

const pliReencodeDebounce = 150 * time.Millisecond

func (h *Host) setLastFrameLocked(f capture.Frame) capture.Frame {
	if f != nil {
		f.Retain()
	}
	h.lastFrameMu.Lock()
	old := h.lastFrame
	h.lastFrame = f
	h.lastFrameMu.Unlock()
	return old
}

func (h *Host) retainLastFrame() capture.Frame {
	h.lastFrameMu.Lock()
	f := h.lastFrame
	if f != nil {
		f.Retain()
	}
	h.lastFrameMu.Unlock()
	return f
}

func (h *Host) reencodeCachedFrameForSession(sess *viewerSession, debounce bool) {
	if sess == nil {
		return
	}
	sess.forceKey.Store(true)
	now := time.Now()
	sess.mu.Lock()
	s := sess.sender
	if s == nil || !s.Connected() {
		sess.mu.Unlock()
		return
	}
	if debounce && !sess.lastCachedIDR.IsZero() && now.Sub(sess.lastCachedIDR) < pliReencodeDebounce {
		sess.mu.Unlock()
		return
	}
	sess.lastCachedIDR = now
	sess.mu.Unlock()

	h.mu.Lock()
	if h.closed || h.locked {
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()

	f := h.retainLastFrame()
	if f == nil {
		return
	}
	defer f.Release()

	fw, fh := f.Size()
	fw &^= 1
	fh &^= 1
	if fw < 2 || fh < 2 {
		return
	}
	h.encodeFrameForSession(sess, f, fw, fh, time.Now())
}

func (h *Host) restartCaptureLocked(forceKey bool) error {
	h.captureOpMu.Lock()
	defer h.captureOpMu.Unlock()

	h.mu.Lock()
	if h.closed || h.locked {
		h.mu.Unlock()
		return errors.New("host closed or locked")
	}
	h.captureGen++
	gen := h.captureGen
	h.cancelCaptureStartLocked()
	parentCtx := h.runCtx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	startCtx, startCancel := context.WithCancel(parentCtx)
	h.captureCancel = startCancel
	oldStream := h.stream
	h.stream = nil
	oldFrame := h.setLastFrameLocked(nil)
	hadErr := h.lastError != ""
	sessions := make([]*viewerSession, 0, len(h.sessions))
	for _, sess := range h.sessions {
		sessions = append(sessions, sess)
	}

	opts := capture.Options{
		Ctx:         startCtx,
		DisplayID:   h.displayID,
		WindowID:    h.windowID,
		Width:       h.targetW,
		Height:      h.targetH,
		FPS:         h.targetFPS,
		PixelFormat: h.streamPixFmt,
		HideCursor:  false,
		Audio:       h.streamAudio,
		OnFrame:     func(f capture.Frame) { h.onCaptureFrameGen(gen, f) },
		OnAlive:     h.onCaptureAlive,
		OnAudioPCM:  h.onAudioPCM,
		OnStop:      h.onCaptureStop,
	}
	if opts.WindowID != 0 {
		opts.DisplayID = 0
	}
	h.mu.Unlock()
	defer func() {
		startCancel()
		h.mu.Lock()
		if h.captureGen == gen {
			h.captureCancel = nil
		}
		h.mu.Unlock()
	}()

	h.watchdog.SetActive(false)
	if oldFrame != nil {
		oldFrame.Release()
	}
	if oldStream != nil {
		oldStream.Stop()
	}
	// Clear again after oldStream.Stop() returns so no trailing callback frame
	// from the stopped stream can remain cached across a source switch.
	if staleFrame := h.setLastFrameLocked(nil); staleFrame != nil {
		staleFrame.Release()
	}
	for _, sess := range sessions {
		sess.closeEncoder()
	}

	st, err := h.backend.StartCapture(opts)
	if err != nil {
		h.mu.Lock()
		if h.closed || h.locked || h.captureGen != gen {
			closedOrLocked := h.closed || h.locked
			h.mu.Unlock()
			if closedOrLocked {
				return errors.New("host closed or locked")
			}
			return errCaptureSuperseded
		}
		canRetry := h.hasScreenPerm
		if canRetry {
			h.lastError = err.Error()
			// Re-arm watchdog under lock so concurrent lock entry cannot be overridden.
			h.watchdog.SetActive(true)
		}
		h.mu.Unlock()
		if canRetry {
			_ = h.sendStatus("")
		}
		return err
	}

	h.mu.Lock()
	if h.closed || h.locked || h.captureGen != gen {
		closedOrLocked := h.closed || h.locked
		h.mu.Unlock()
		st.Stop()
		if closedOrLocked {
			return errors.New("host closed or locked")
		}
		return errCaptureSuperseded
	}
	h.stream = st
	h.lastError = ""
	if forceKey {
		for _, sess := range h.sessions {
			sess.forceKey.Store(true)
		}
	}
	h.watchdog.SetActive(true)
	h.mu.Unlock()

	if hadErr {
		_ = h.sendStatus("")
	}
	return nil
}

// onCaptureAlive fires on every SCStream video callback (including SCFrameStatusIdle)
// so a static desktop keeps the watchdog alive without inflating totalFrames.
func (h *Host) onCaptureAlive() {
	h.watchdog.MarkFrame()
}

func (h *Host) onCaptureStop(_ error) {
	h.mu.Lock()
	if h.closed || h.locked {
		h.mu.Unlock()
		return
	}
	wasWindow := h.windowID != 0
	if wasWindow {
		// Window closed -> automatically fall back to active phone display or main display.
		h.windowID = 0
		h.selectedWindow = nil
		if h.phoneInfo != nil {
			h.mode = "phone"
			h.displayID = h.phoneInfo.DisplayID
		} else {
			h.mode = "display"
			h.displayID = h.backend.MainDisplayID()
			if h.displayID == 0 && len(h.displays) > 0 {
				h.displayID = h.displays[0].DisplayID
			}
		}
		h.recomputeTargetSizeForCurrentSourceLocked()
	}
	h.mu.Unlock()

	if wasWindow {
		_ = h.restartCaptureLocked(true)
		_ = h.sendStatus("")
		return
	}
	h.triggerRebuild("stream_stopped")
}

func (h *Host) triggerRebuild(_ string) {
	if !h.rebuildScheduled.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer h.rebuildScheduled.Store(false)
		h.mu.Lock()
		closed := h.closed
		locked := h.locked
		hasPerm := h.hasScreenPerm
		h.mu.Unlock()
		if closed || locked || !hasPerm {
			return
		}
		_ = h.restartCaptureLocked(true)
	}()
}

func (h *Host) onCaptureFrame(f capture.Frame) {
	h.onCaptureFrameInner(0, false, f)
}

func (h *Host) onCaptureFrameGen(gen uint64, f capture.Frame) {
	h.onCaptureFrameInner(gen, true, f)
}

func (h *Host) onCaptureFrameInner(gen uint64, checkGen bool, f capture.Frame) {
	h.mu.Lock()
	if h.closed || h.locked || (checkGen && h.captureGen != gen) {
		h.mu.Unlock()
		return
	}
	oldFrame := h.setLastFrameLocked(f)
	h.watchdog.MarkFrame()
	h.totalFrames.Add(1)
	activeSessions := make([]*viewerSession, 0, len(h.sessions))
	anyConnected := false
	for _, sess := range h.sessions {
		sess.mu.Lock()
		s := sess.sender
		sess.mu.Unlock()
		if s != nil && s.Connected() {
			anyConnected = true
			activeSessions = append(activeSessions, sess)
		}
	}
	if !anyConnected {
		now := time.Now()
		if !h.lastJPEGSent.IsZero() && now.Sub(h.lastJPEGSent) < h.cfg.JPEGInterval {
			h.mu.Unlock()
			if oldFrame != nil {
				oldFrame.Release()
			}
			return
		}
		h.lastJPEGSent = now
		h.mu.Unlock()
		if oldFrame != nil {
			oldFrame.Release()
		}

		jpg, w, ht, err := f.EncodeJPEG(1280, 72)
		if err != nil || len(jpg) == 0 {
			return
		}
		seq := h.jpegSeq.Add(1)
		wire, err := ipc.EncodeBinaryJPEGFrame(seq, uint16(w), uint16(ht), jpg)
		if err != nil {
			return
		}
		_ = h.wr.WriteBinaryFrame(wire)
		return
	}
	h.mu.Unlock()
	if oldFrame != nil {
		oldFrame.Release()
	}

	fw, fh := f.Size()
	fw &^= 1
	fh &^= 1
	if fw < 2 || fh < 2 {
		return
	}

	now := time.Now()
	for _, sess := range activeSessions {
		h.encodeFrameForSession(sess, f, fw, fh, now)
	}
}

func (h *Host) encodeFrameForSession(sess *viewerSession, f capture.Frame, fw, fh int, now time.Time) {
	sess.encodeMu.Lock()
	defer sess.encodeMu.Unlock()

	sess.mu.Lock()
	s := sess.sender
	if s == nil || !s.Connected() {
		sess.mu.Unlock()
		return
	}
	mode := s.BoundMode()
	var oldEnc encoder.VideoEncoder
	if sess.enc == nil || sess.encW != fw || sess.encH != fh || sess.encMode != mode {
		if !sess.encFailUntil.IsZero() && now.Before(sess.encFailUntil) {
			sess.mu.Unlock()
			return
		}
		oldEnc = sess.enc
		sess.enc = nil
		bps := sess.targetBitrate
		if bps <= 0 {
			bps = 4_000_000
		}
		fps := sess.targetFPS
		if fps <= 0 {
			fps = 30
		}
		targetSender := s
		enc, err := h.backend.NewEncoder(encoder.Config{
			Width:   fw,
			Height:  fh,
			Mode:    mode,
			Bitrate: bps,
			FPS:     fps,
			OnOut: func(out encoder.EncOutput) {
				if len(out.AnnexB) > 0 {
					_ = targetSender.WriteVideoAU(out.AnnexB)
				}
			},
		})
		if err != nil {
			shift := min(sess.encFailCount, 4)
			backoff := min(5*time.Second, (500*time.Millisecond)<<shift)
			sess.encFailCount++
			sess.encFailUntil = now.Add(backoff)
			viewerID := sess.viewerID
			sess.mu.Unlock()
			if oldEnc != nil {
				oldEnc.Close()
			}
			_ = h.sendHostMessage(viewerID, ipc.RtcStateMessage{
				Type:   "rtc",
				State:  "failed",
				Codec:  string(mode),
				Reason: fmt.Sprintf("encoder_init_failed: %v", err),
			})
			return
		}
		sess.enc = enc
		sess.encW = fw
		sess.encH = fh
		sess.encMode = mode
		sess.encStart = now
		sess.lastEncTS = 0
		sess.encFailCount = 0
		sess.encFailUntil = time.Time{}
		sess.forceKey.Store(true)
	}
	enc := sess.enc
	ts := now.Sub(sess.encStart)
	if ts <= sess.lastEncTS && sess.lastEncTS > 0 {
		ts = sess.lastEncTS + time.Millisecond
	}
	sess.lastEncTS = ts
	sess.mu.Unlock()

	if oldEnc != nil {
		oldEnc.Close()
	}

	fk := sess.forceKey.Swap(false)
	if err := enc.EncodePixelBuffer(f.PixelBuffer(), ts, fk); err != nil {
		// Normal concurrent close from rtc_stop / rtc_start / OnCodecBound: do NOT
		// tear down capture or disrupt other viewers.
		if errors.Is(err, encoder.ErrEncoderClosed) || sess.currentEncoder() != enc {
			return
		}
		// Hardware encoder error scoped to this viewer: recycle only this viewer's encoder.
		sess.closeEncoder()
		sess.forceKey.Store(true)
	}
}

func (h *Host) onAudioPCM(pcm []float32) {
	h.mu.Lock()
	op := h.opus
	var targets []*rtc.Sender
	for _, sess := range h.sessions {
		if !sess.audio {
			continue
		}
		sess.mu.Lock()
		s := sess.sender
		sess.mu.Unlock()
		if s != nil && s.Connected() {
			targets = append(targets, s)
		}
	}
	h.mu.Unlock()
	if op == nil || len(targets) == 0 {
		return
	}
	pkts, err := op.Encode(pcm)
	if err != nil {
		return
	}
	for _, pkt := range pkts {
		for _, s := range targets {
			_ = s.WriteAudioOpus(pkt)
		}
	}
}

func (h *Host) pulseLoop(ctx context.Context) {
	tick := time.NewTicker(h.cfg.PulseInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			seq := h.pulseSeq.Add(1)
			frames := h.totalFrames.Load()
			ageMs := math.Round(float64(h.watchdog.CaptureAge().Microseconds())/100.0) / 10.0
			_ = h.sendHostMessage("", ipc.PulseMessage{
				Type:         "pulse",
				Seq:          seq,
				Frames:       frames,
				CaptureAgeMs: ageMs,
				TimestampMs:  time.Now().UnixMilli(),
			})
		}
	}
}

func (h *Host) statsLoop(ctx context.Context) {
	tick := time.NewTicker(h.cfg.StatsInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			h.mu.Lock()
			sessions := make([]*viewerSession, 0, len(h.sessions))
			for _, sess := range h.sessions {
				sessions = append(sessions, sess)
			}
			streamW, streamH := 0, 0
			if h.stream != nil {
				streamW, streamH = h.stream.Size()
			}
			h.mu.Unlock()

			ageMs := math.Round(float64(h.watchdog.CaptureAge().Microseconds())/100.0) / 10.0
			for _, sess := range sessions {
				sess.mu.Lock()
				s := sess.sender
				w, ht := sess.encW, sess.encH
				viewerID := sess.viewerID
				sess.mu.Unlock()
				if s == nil || !s.Connected() {
					continue
				}
				if w == 0 || ht == 0 {
					w, ht = streamW, streamH
				}
				st := s.StatsSnapshot()
				limitKbps := st.TargetKbps
				_ = h.sendHostMessage(viewerID, ipc.RtcStatsMessage{
					Type:         "rtc_stats",
					Width:        w,
					Height:       ht,
					FPS:          st.FPS,
					Kbps:         st.Kbps,
					RTTMs:        st.RTTMs,
					Codec:        st.Codec,
					Path:         st.Path,
					LimitKbps:    &limitKbps,
					CaptureAgeMs: ageMs,
				})
			}
		}
	}
}

func (h *Host) sendHostMessage(targetViewerID string, msg any) error {
	return h.wr.WriteJSON(ipc.HostEnvelope{
		Type:           "msg",
		TargetViewerID: targetViewerID,
		Message:        msg,
	})
}

func (h *Host) sendStatus(targetViewerID string) error {
	h.mu.Lock()
	displays := make([]ipc.DisplayInfo, 0, len(h.displays))
	width, height := 0, 0
	scale := 1.0
	var phoneDispID uint32
	if h.phoneInfo != nil {
		phoneDispID = h.phoneInfo.DisplayID
	}
	for _, d := range h.displays {
		displays = append(displays, ipc.DisplayInfo{
			ID:      d.DisplayID,
			Name:    d.Name,
			Width:   d.Width,
			Height:  d.Height,
			Scale:   d.Scale,
			Primary: d.Primary,
			Virtual: phoneDispID != 0 && d.DisplayID == phoneDispID,
			Bounds:  &ipc.Rect{X: d.Frame.X, Y: d.Frame.Y, Width: d.Frame.W, Height: d.Frame.H},
		})
		if d.DisplayID == h.displayID || (width == 0 && d.Primary) {
			width = d.Width
			height = d.Height
			scale = d.Scale
		}
	}
	if width == 0 && len(h.displays) > 0 {
		width = h.displays[0].Width
		height = h.displays[0].Height
		scale = h.displays[0].Scale
	}
	var selWin *ipc.WindowSummary
	if h.selectedWindow != nil {
		cp := *h.selectedWindow
		selWin = &cp
	}
	phoneState := ipc.PhoneDisplayState{
		Active:    false,
		Supported: h.vdSupported,
		Error:     h.phoneError,
	}
	if h.phoneInfo != nil {
		phoneState = ipc.PhoneDisplayState{
			Active:    true,
			Supported: true,
			DisplayID: h.phoneInfo.DisplayID,
			Width:     int(math.Round(h.phoneInfo.Width)),
			Height:    int(math.Round(h.phoneInfo.Height)),
			Scale:     h.phoneInfo.Scale,
		}
	}
	privMgr := h.privMgr
	msg := ipc.StatusMessage{
		Type:         "status",
		DisplayID:    h.displayID,
		Width:        width,
		Height:       height,
		Scale:        scale,
		Mode:         h.mode,
		Locked:       h.locked,
		Displays:     displays,
		Windows:      h.ctrl != nil || h.hasScreenPerm,
		Window:       selWin,
		PhoneDisplay: phoneState,
		Audio:        h.streamAudio,
		Codecs:       SupportedCodecs(),
		Error:        h.lastError,
	}
	h.mu.Unlock()
	if privMgr != nil {
		msg.PrivacyScreen = privMgr.Status()
	} else {
		msg.PrivacyScreen = ipc.PrivacyStatus{
			State:     "unsupported",
			Supported: false,
			Reason:    "not_configured",
		}
	}
	return h.sendHostMessage(targetViewerID, msg)
}

// Close releases all capture, encoding, audio, WebRTC, control helper, and watchdog resources cleanly.
func (h *Host) Close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	h.captureGen++
	h.cancelCaptureStartLocked()
	sessions := make([]*viewerSession, 0, len(h.sessions))
	for k, sess := range h.sessions {
		sessions = append(sessions, sess)
		delete(h.sessions, k)
	}
	st := h.stream
	h.stream = nil
	oldFrame := h.setLastFrameLocked(nil)
	op := h.opus
	h.opus = nil
	ctrl := h.ctrl
	h.mu.Unlock()

	h.watchdog.SetActive(false)
	h.watchdog.Stop()
	if oldFrame != nil {
		oldFrame.Release()
	}
	for _, sess := range sessions {
		sess.close()
	}
	if st != nil {
		st.Stop()
	}
	if staleFrame := h.setLastFrameLocked(nil); staleFrame != nil {
		staleFrame.Release()
	}
	if op != nil {
		op.Close()
	}
	// Guarantee zero residual privacy panels or virtual display subprocesses on exit,
	// restoring snapshotted windows before closing the control helper.
	if h.privMgr != nil {
		h.privOpMu.Lock()
		_ = h.privMgr.Disable("host_closed")
		h.privOpMu.Unlock()
	}
	if h.vdMgr != nil {
		h.vdOpMu.Lock()
		h.disablePhoneDisplayLocked(context.Background(), false)
		h.vdOpMu.Unlock()
	}
	if ctrl != nil {
		_ = ctrl.Close()
	}
}
