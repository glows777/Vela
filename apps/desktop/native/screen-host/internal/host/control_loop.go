package host

import (
	"context"
	"encoding/json"
	"math"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/control"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/rtc"
)

const (
	// Wire limits mirrored 1:1 from apps/desktop/src/shared/screen-protocol.ts.
	maxInboundTextChars      = 16_384
	maxInboundKeyChars       = 64
	maxClipboardChars        = 65_536
	maxInputQueueDepth       = 256
)

type queuedInput struct {
	viewerID string
	raw      json.RawMessage
}

func isValidPointerAction(action string) bool {
	switch action {
	case "move", "down", "up", "click", "double", "right", "middle":
		return true
	default:
		return false
	}
}

func isValidKeyAction(action string) bool {
	switch action {
	case "", "press", "down", "up":
		return true
	default:
		return false
	}
}

func isValidKeyModifier(mod string) bool {
	switch mod {
	case "cmd", "ctrl", "alt", "shift", "fn":
		return true
	default:
		return false
	}
}

func isValidScrollAxis(axis string) bool {
	switch axis {
	case "", "vertical", "horizontal":
		return true
	default:
		return false
	}
}

func isFiniteFloat(p *float64) bool {
	return p != nil && !math.IsNaN(*p) && !math.IsInf(*p, 0)
}

func isUnitFloat(p *float64) bool {
	return isFiniteFloat(p) && *p >= 0 && *p <= 1
}

func (h *Host) currentInputTarget() (displayID uint32, windowID uint32) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.mode == "window" && h.windowID != 0 {
		return h.displayID, h.windowID
	}
	return h.displayID, 0
}

func (h *Host) enqueueMotion(raw []byte) {
	if h.ctrl == nil || len(raw) == 0 || len(raw) > rtc.MaxDataChannelMessageBytes {
		return
	}
	var cmd ipc.PointerCommand
	if err := json.Unmarshal(raw, &cmd); err != nil {
		return
	}
	if cmd.Type != "pointer" || cmd.Action != "move" || !isUnitFloat(cmd.X) || !isUnitFloat(cmd.Y) {
		return
	}
	displayID, windowID := h.currentInputTarget()
	req := control.PointerRequest{
		Action:    "move",
		X:         *cmd.X,
		Y:         *cmd.Y,
		DisplayID: displayID,
		WindowID:  windowID,
	}

	h.motionMu.Lock()
	h.pendingMotion = &req
	h.motionMu.Unlock()

	select {
	case h.motionNotify <- struct{}{}:
	default:
	}
}

func (h *Host) takePendingMotion() *control.PointerRequest {
	h.motionMu.Lock()
	req := h.pendingMotion
	h.pendingMotion = nil
	h.motionMu.Unlock()
	return req
}

func (h *Host) clearPendingMotion() {
	h.motionMu.Lock()
	h.pendingMotion = nil
	h.motionMu.Unlock()
}

func (h *Host) enqueueInput(viewerID string, raw json.RawMessage) {
	if h.ctrl == nil || len(raw) == 0 || len(raw) > rtc.MaxDataChannelMessageBytes {
		return
	}
	cp := append(json.RawMessage(nil), raw...)
	select {
	case h.inputCh <- queuedInput{viewerID: viewerID, raw: cp}:
	default:
		// Drop oldest only if severely backed up, never deadlock WebRTC DC callback.
		select {
		case <-h.inputCh:
		default:
		}
		select {
		case h.inputCh <- queuedInput{viewerID: viewerID, raw: cp}:
		default:
		}
	}
}

// inputLoop is the sole serialized dispatcher for BOTH coalesced `motion`
// pointer moves and ordered discrete `input` commands, guaranteeing that a
// previously popped stale move can never execute after a newer down/up/click.
func (h *Host) inputLoop(ctx context.Context) {
	for {
		// Prioritize ordered discrete inputs over coalesced motion moves.
		select {
		case <-ctx.Done():
			return
		case item := <-h.inputCh:
			h.executeInputCommand(ctx, item.viewerID, item.raw)
			continue
		default:
		}

		if req := h.takePendingMotion(); req != nil {
			if ctx.Err() != nil {
				return
			}
			_ = h.ctrl.Pointer(ctx, *req)
			continue
		}

		select {
		case <-ctx.Done():
			return
		case item := <-h.inputCh:
			h.executeInputCommand(ctx, item.viewerID, item.raw)
		case <-h.motionNotify:
		}
	}
}

func (h *Host) executeInputCommand(ctx context.Context, _ string, raw json.RawMessage) {
	if h.ctrl == nil || len(raw) == 0 || len(raw) > rtc.MaxDataChannelMessageBytes {
		return
	}
	var probe ipc.ViewerTypeProbe
	if err := json.Unmarshal(raw, &probe); err != nil {
		return
	}
	displayID, windowID := h.currentInputTarget()

	switch probe.Type {
	case "pointer":
		var cmd ipc.PointerCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		if !isValidPointerAction(cmd.Action) || !isUnitFloat(cmd.X) || !isUnitFloat(cmd.Y) {
			return
		}
		if cmd.Action == "move" {
			h.enqueueMotion(raw)
			return
		}
		// Prevent a queued stale move from firing after a click/down/up.
		h.clearPendingMotion()
		_ = h.ctrl.Pointer(ctx, control.PointerRequest{
			Action:    cmd.Action,
			X:         *cmd.X,
			Y:         *cmd.Y,
			DisplayID: displayID,
			WindowID:  windowID,
			Fresh:     cmd.Fresh,
		})
	case "scroll":
		var cmd ipc.ScrollCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		if !isFiniteFloat(cmd.DX) || !isFiniteFloat(cmd.DY) {
			return
		}
		if cmd.X != nil && !isUnitFloat(cmd.X) {
			return
		}
		if cmd.Y != nil && !isUnitFloat(cmd.Y) {
			return
		}
		_ = h.ctrl.Scroll(ctx, control.ScrollRequest{
			DX:        *cmd.DX,
			DY:        *cmd.DY,
			X:         cmd.X,
			Y:         cmd.Y,
			DisplayID: displayID,
			WindowID:  windowID,
		})
	case "scroll_to":
		var cmd ipc.ScrollToCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		if !isUnitFloat(cmd.Value) || !isValidScrollAxis(cmd.Axis) {
			return
		}
		_ = h.ctrl.ScrollTo(ctx, control.ScrollToRequest{
			Value:     *cmd.Value,
			Axis:      cmd.Axis,
			DisplayID: displayID,
			WindowID:  windowID,
		})
	case "key":
		var cmd ipc.KeyCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		if len(cmd.Key) == 0 || utf8.RuneCountInString(cmd.Key) > maxInboundKeyChars || !isValidKeyAction(cmd.Action) {
			return
		}
		for _, m := range cmd.Modifiers {
			if !isValidKeyModifier(m) {
				return
			}
		}
		action := cmd.Action
		if action == "" {
			action = "press"
		}
		_ = h.ctrl.Key(ctx, control.KeyRequest{
			Key:       cmd.Key,
			Action:    action,
			Modifiers: cmd.Modifiers,
		})
	case "text":
		var cmd ipc.TextCommand
		if json.Unmarshal(raw, &cmd) != nil || cmd.Text == nil {
			return
		}
		runeCount := utf8.RuneCountInString(*cmd.Text)
		if runeCount == 0 || runeCount > maxInboundTextChars {
			return
		}
		_ = h.ctrl.Text(ctx, control.TextRequest{
			Text:     *cmd.Text,
			WindowID: windowID,
		})
	case "clipboard":
		var cmd ipc.ClipboardCommand
		if json.Unmarshal(raw, &cmd) != nil || cmd.Text == nil {
			return
		}
		if utf8.RuneCountInString(*cmd.Text) > maxClipboardChars {
			return
		}
		h.handleClipboardSet(ctx, *cmd.Text)
	case "focus_window":
		var cmd ipc.FocusWindowCommand
		if json.Unmarshal(raw, &cmd) != nil || cmd.WindowID == 0 {
			return
		}
		h.handleFocusWindow(ctx, cmd.WindowID)
	case "close_window":
		var cmd ipc.CloseWindowCommand
		if json.Unmarshal(raw, &cmd) != nil || cmd.WindowID == 0 {
			return
		}
		h.handleCloseWindow(ctx, cmd.WindowID)
	case "focus_previous":
		h.handleFocusPrevious(ctx)
	}
}

func (h *Host) onMotionDataChannel(raw []byte) {
	h.enqueueMotion(raw)
}

func (h *Host) onInputDataChannel(viewerID string, raw []byte) {
	h.enqueueInput(viewerID, raw)
}

// MARK: - Window Controls

func windowsSummariesEqual(a, b []ipc.WindowSummary) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (h *Host) refreshWindows(ctx context.Context, onlyIfChanged bool) []ipc.WindowSummary {
	if h.ctrl == nil {
		return nil
	}
	wins, err := h.ctrl.WindowsList(ctx)
	if err != nil {
		return nil
	}
	if wins == nil {
		wins = []ipc.WindowSummary{}
	} else {
		wins = ipc.TrimWindowsToFrameBudget(wins, ipc.MaxJSONFrameBytes)
	}

	h.mu.Lock()
	if h.windowID != 0 {
		var matched *ipc.WindowSummary
		for i := range wins {
			if wins[i].ID == h.windowID {
				cp := wins[i]
				matched = &cp
				break
			}
		}
		h.selectedWindow = matched
	} else {
		h.selectedWindow = nil
	}
	changed := !h.hasLastWindows || !windowsSummariesEqual(h.lastWindows, wins)
	h.mu.Unlock()

	if !onlyIfChanged || changed {
		if err := h.sendHostMessage("", ipc.WindowsMessage{
			Type:    "windows",
			Windows: wins,
		}); err == nil {
			h.mu.Lock()
			h.lastWindows = append([]ipc.WindowSummary(nil), wins...)
			h.hasLastWindows = true
			h.mu.Unlock()
		}
	}
	return wins
}

func (h *Host) refreshAndBroadcastWindows(ctx context.Context) []ipc.WindowSummary {
	return h.refreshWindows(ctx, false)
}

func (h *Host) windowsLoop(ctx context.Context) {
	if h.ctrl == nil {
		return
	}
	tick := time.NewTicker(h.cfg.WindowsPollInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			h.mu.Lock()
			skip := h.closed || h.locked
			h.mu.Unlock()
			if skip {
				continue
			}
			h.refreshWindows(ctx, true)
		}
	}
}

func (h *Host) handleFocusWindow(ctx context.Context, windowID uint32) {
	if h.ctrl == nil || windowID == 0 {
		return
	}
	h.mu.Lock()
	phoneDisplayID := uint32(0)
	if h.phoneInfo != nil && h.mode == "phone" && !h.locked {
		phoneDisplayID = h.phoneInfo.DisplayID
	}
	h.mu.Unlock()

	if phoneDisplayID != 0 {
		h.moveWindowOntoPhoneDisplay(ctx, phoneDisplayID, windowID)
	}
	_, _ = h.ctrl.FocusWindow(ctx, windowID)
	h.refreshAndBroadcastWindows(ctx)
}

func (h *Host) handleCloseWindow(ctx context.Context, windowID uint32) {
	if h.ctrl == nil || windowID == 0 {
		return
	}
	if err := h.ctrl.CloseWindow(ctx, windowID); err != nil {
		// Preserve current capture target on close failure so a failed window
		// close (e.g. AX denied or no close button) never exposes the full desktop.
		h.refreshAndBroadcastWindows(ctx)
		return
	}

	h.mu.Lock()
	wasSelected := h.windowID == windowID
	if wasSelected {
		h.windowID = 0
		h.selectedWindow = nil
		if h.phoneInfo != nil {
			if !h.locked {
				h.mode = "phone"
			} else {
				h.prevModeBeforeLock = "phone"
			}
			h.displayID = h.phoneInfo.DisplayID
		} else {
			if !h.locked {
				h.mode = "display"
			} else {
				h.prevModeBeforeLock = "display"
			}
			h.displayID = h.backend.MainDisplayID()
			if h.displayID == 0 && len(h.displays) > 0 {
				h.displayID = h.displays[0].DisplayID
			}
		}
		h.recomputeTargetSizeForCurrentSourceLocked()
	}
	isLocked := h.locked
	hasPerm := h.hasScreenPerm
	h.mu.Unlock()

	if wasSelected && !isLocked && hasPerm {
		_ = h.restartCaptureLocked(true)
	}
	h.refreshAndBroadcastWindows(ctx)
	if wasSelected {
		_ = h.sendStatus("")
	}
}

func (h *Host) handleFocusPrevious(ctx context.Context) {
	if h.ctrl == nil {
		return
	}
	_, _ = h.ctrl.FocusPrevious(ctx)
	h.refreshAndBroadcastWindows(ctx)
}

// MARK: - Bidirectional Clipboard Sync (transient-filtered & echo-suppressed)

func truncateUTF8Runes(s string, maxChars int) string {
	if utf8.RuneCountInString(s) <= maxChars {
		return s
	}
	count := 0
	for idx := range s {
		if count == maxChars {
			return s[:idx]
		}
		count++
	}
	return s
}

func (h *Host) handleClipboardSet(ctx context.Context, text string) {
	if h.ctrl == nil {
		return
	}
	h.clipMu.Lock()
	defer h.clipMu.Unlock()
	cc, err := h.ctrl.ClipboardSet(ctx, text)
	if err != nil {
		return
	}
	h.clipInitialized = true
	h.clipLastChangeCount = cc
	h.clipLastRemoteSetCount = cc
	h.clipLastText = text
}

func (h *Host) pollClipboardOnce(ctx context.Context) {
	if h.ctrl == nil {
		return
	}
	h.mu.Lock()
	locked := h.locked
	closed := h.closed
	h.mu.Unlock()
	if locked || closed {
		return
	}

	h.clipMu.Lock()
	snap, err := h.ctrl.ClipboardGet(ctx)
	if err != nil {
		h.clipMu.Unlock()
		return
	}
	if !h.clipInitialized {
		h.clipInitialized = true
		h.clipLastChangeCount = snap.ChangeCount
		if !snap.Transient && snap.HasText {
			h.clipLastText = snap.Text
		}
		h.clipMu.Unlock()
		return
	}
	if snap.ChangeCount == h.clipLastChangeCount {
		h.clipMu.Unlock()
		return
	}
	h.clipLastChangeCount = snap.ChangeCount
	if snap.Transient || !snap.HasText || snap.ChangeCount == h.clipLastRemoteSetCount {
		h.clipMu.Unlock()
		return
	}
	text := truncateUTF8Runes(snap.Text, maxClipboardChars)
	if text == "" || text == h.clipLastText {
		h.clipMu.Unlock()
		return
	}
	h.clipLastText = text
	h.clipMu.Unlock()

	_ = h.sendHostMessage("", ipc.ClipboardMessage{
		Type: "clipboard",
		Text: text,
	})
}

func (h *Host) clipboardLoop(ctx context.Context) {
	if h.ctrl == nil {
		return
	}
	// Establish initial baseline immediately so pre-existing clipboard is not re-broadcast.
	h.pollClipboardOnce(ctx)

	tick := time.NewTicker(h.cfg.ClipboardPollInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			h.pollClipboardOnce(ctx)
		}
	}
}

// MARK: - First-Class Lock Screen State Machine

func (h *Host) checkScreenLocked(ctx context.Context) (bool, error) {
	if h.isScreenLocked != nil {
		return h.isScreenLocked(), nil
	}
	if h.ctrl == nil {
		return false, nil
	}
	return h.ctrl.LockStatus(ctx)
}

func (h *Host) lockLoop(ctx context.Context) {
	if h.ctrl == nil && h.isScreenLocked == nil {
		return
	}
	tick := time.NewTicker(h.cfg.LockPollInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			h.syncLockState(ctx)
		}
	}
}

func (h *Host) syncLockState(ctx context.Context) {
	if (h.ctrl == nil && h.isScreenLocked == nil) || ctx.Err() != nil {
		return
	}
	isLocked, err := h.checkScreenLocked(ctx)
	if err != nil {
		return
	}

	h.lockStateMu.Lock()
	defer h.lockStateMu.Unlock()

	h.mu.Lock()
	wasLocked := h.locked
	closed := h.closed
	h.mu.Unlock()
	if closed {
		return
	}

	if isLocked && !wasLocked {
		h.enterLockedStateLocked(ctx)
	} else if !isLocked && wasLocked {
		h.exitLockedStateLocked(ctx)
	}
}

func (h *Host) enterLockedStateLocked(parentCtx context.Context) {
	h.mu.Lock()
	if h.closed || h.locked {
		h.mu.Unlock()
		return
	}
	if h.mode != "locked" && h.mode != "" {
		h.prevModeBeforeLock = h.mode
	}
	if h.prevModeBeforeLock == "" {
		h.prevModeBeforeLock = "display"
	}
	h.locked = true
	h.mode = "locked"
	h.lastError = ""
	h.captureGen++
	h.cancelCaptureStartLocked()
	h.watchdog.SetActive(false)
	oldStream := h.stream
	h.stream = nil
	oldFrame := h.setLastFrameLocked(nil)
	h.mu.Unlock()

	if oldFrame != nil {
		oldFrame.Release()
	}
	if oldStream != nil {
		oldStream.Stop()
	}
	if staleFrame := h.setLastFrameLocked(nil); staleFrame != nil {
		staleFrame.Release()
	}
	if h.privMgr != nil {
		_, _ = h.privMgr.OnHostLocked()
	}

	_ = h.sendStatus("")
	h.startLockCaptureLoopLocked(parentCtx)
}

func (h *Host) exitLockedStateLocked(ctx context.Context) {
	h.stopLockCaptureLoopLocked()

	h.mu.Lock()
	if h.closed || !h.locked {
		h.mu.Unlock()
		return
	}
	h.locked = false
	restoreMode := h.prevModeBeforeLock
	if restoreMode == "" || restoreMode == "locked" {
		restoreMode = "display"
	}
	h.mode = restoreMode
	hasPerm := h.hasScreenPerm
	h.mu.Unlock()

	_ = h.sendStatus("")

	if hasPerm {
		// Rebuild SCStream and force IDR keyframe recovery on all active WebRTC viewers.
		_ = h.restartCaptureLocked(true)
	}
	h.refreshAndBroadcastWindows(ctx)
}

func (h *Host) startLockCaptureLoopLocked(parentCtx context.Context) {
	h.stopLockCaptureLoopLocked()
	if h.ctrl == nil {
		return
	}
	loopCtx, cancel := context.WithCancel(parentCtx)
	var wg sync.WaitGroup
	wg.Add(1)
	h.lockCaptureCancel = cancel
	h.lockCaptureWG = &wg

	go func() {
		defer wg.Done()
		h.captureAndEmitLockFrame(loopCtx)
		tick := time.NewTicker(h.cfg.LockFrameInterval)
		defer tick.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-tick.C:
				h.captureAndEmitLockFrame(loopCtx)
			}
		}
	}()
}

func (h *Host) stopLockCaptureLoopLocked() {
	if h.lockCaptureCancel != nil {
		h.lockCaptureCancel()
		h.lockCaptureCancel = nil
	}
	if h.lockCaptureWG != nil {
		h.lockCaptureWG.Wait()
		h.lockCaptureWG = nil
	}
}

func (h *Host) captureAndEmitLockFrame(ctx context.Context) {
	if h.ctrl == nil || ctx.Err() != nil {
		return
	}
	h.mu.Lock()
	if h.closed || !h.locked {
		h.mu.Unlock()
		return
	}
	displayID := h.displayID
	h.mu.Unlock()

	frame, err := h.ctrl.LockCapture(ctx, displayID, 1280, 0.72)
	if err != nil || len(frame.JPEG) < 2 {
		return
	}
	seq := h.jpegSeq.Add(1)
	wire, err := ipc.EncodeBinaryJPEGFrame(seq, frame.Width, frame.Height, frame.JPEG)
	if err != nil {
		return
	}
	if err := h.wr.WriteBinaryFrame(wire); err == nil {
		h.totalFrames.Add(1)
		h.watchdog.MarkFrame()
	}
}

func (h *Host) handleUnlock(ctx context.Context, viewerID string, raw json.RawMessage) {
	defer clear(raw)
	// Defense in depth: never process or broadcast unlock results without an explicit target viewer.
	if viewerID == "" {
		return
	}

	var cmd ipc.UnlockCommand
	if err := json.Unmarshal(raw, &cmd); err != nil || cmd.Password == "" {
		_ = h.sendHostMessage(viewerID, ipc.UnlockResultMessage{
			Type:    "unlock_result",
			Status:  "error",
			Message: "empty_password",
		})
		return
	}
	password := cmd.Password
	cmd.Password = ""

	if h.ctrl == nil {
		password = ""
		_ = h.sendHostMessage(viewerID, ipc.UnlockResultMessage{
			Type:    "unlock_result",
			Status:  "error",
			Message: "control_helper_unavailable",
		})
		return
	}

	res, err := h.ctrl.Unlock(ctx, password)
	password = ""

	if err != nil {
		_ = h.sendHostMessage(viewerID, ipc.UnlockResultMessage{
			Type:    "unlock_result",
			Status:  "error",
			Message: "unlock_failed",
		})
		return
	}

	status := res.Status
	if status == "" {
		status = "error"
	}
	_ = h.sendHostMessage(viewerID, ipc.UnlockResultMessage{
		Type:    "unlock_result",
		Status:  status,
		Message: res.Message,
	})

	if status == "unlocked" {
		h.syncLockState(ctx)
	}
}

func (h *Host) handleLockNow(ctx context.Context) {
	if h.ctrl == nil {
		return
	}
	// Restore windows and tear down any active virtual display BEFORE locking
	// the screen, because macOS Accessibility rejects AX window moves once locked.
	h.mu.Lock()
	hasPhone := h.phoneInfo != nil
	h.mu.Unlock()
	if hasPhone {
		h.vdOpMu.Lock()
		h.disablePhoneDisplayLocked(ctx, false)
		h.vdOpMu.Unlock()
	}
	_ = h.ctrl.LockNow(ctx)
	h.syncLockState(ctx)
}
