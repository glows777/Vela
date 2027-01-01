package host

import (
	"context"
	"encoding/json"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/control"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

const (
	// Matches MAX_CLIPBOARD_CHARS in apps/desktop/src/shared/screen-protocol.ts.
	maxOutboundClipboardChars = 65_536
	maxInputQueueDepth        = 256
)

type queuedInput struct {
	viewerID string
	raw      json.RawMessage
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
	if h.ctrl == nil {
		return
	}
	var cmd ipc.PointerCommand
	if err := json.Unmarshal(raw, &cmd); err != nil {
		return
	}
	if cmd.Type != "pointer" || cmd.Action != "move" {
		return
	}
	displayID, windowID := h.currentInputTarget()
	req := control.PointerRequest{
		Action:    "move",
		X:         cmd.X,
		Y:         cmd.Y,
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
	if h.ctrl == nil {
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
	if h.ctrl == nil {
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
		if cmd.Action == "move" {
			h.enqueueMotion(raw)
			return
		}
		// Prevent a queued stale move from firing after a click/up.
		h.clearPendingMotion()
		_ = h.ctrl.Pointer(ctx, control.PointerRequest{
			Action:    cmd.Action,
			X:         cmd.X,
			Y:         cmd.Y,
			DisplayID: displayID,
			WindowID:  windowID,
			Fresh:     cmd.Fresh,
		})
	case "scroll":
		var cmd ipc.ScrollCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		_ = h.ctrl.Scroll(ctx, control.ScrollRequest{
			DX:        cmd.DX,
			DY:        cmd.DY,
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
		_ = h.ctrl.ScrollTo(ctx, control.ScrollToRequest{
			Value:     cmd.Value,
			Axis:      cmd.Axis,
			DisplayID: displayID,
			WindowID:  windowID,
		})
	case "key":
		var cmd ipc.KeyCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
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
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		_ = h.ctrl.Text(ctx, control.TextRequest{
			Text:     cmd.Text,
			WindowID: windowID,
		})
	case "clipboard":
		var cmd ipc.ClipboardMessage
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		h.handleClipboardSet(ctx, cmd.Text)
	case "focus_window":
		var cmd ipc.FocusWindowCommand
		if json.Unmarshal(raw, &cmd) != nil {
			return
		}
		h.handleFocusWindow(ctx, cmd.WindowID)
	case "close_window":
		var cmd ipc.CloseWindowCommand
		if json.Unmarshal(raw, &cmd) != nil {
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

func (h *Host) refreshAndBroadcastWindows(ctx context.Context) []ipc.WindowSummary {
	if h.ctrl == nil {
		return nil
	}
	wins, err := h.ctrl.WindowsList(ctx)
	if err != nil {
		return nil
	}
	if wins == nil {
		wins = []ipc.WindowSummary{}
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
	h.mu.Unlock()

	_ = h.sendHostMessage("", ipc.WindowsMessage{
		Type:    "windows",
		Windows: wins,
	})
	return wins
}

func (h *Host) handleFocusWindow(ctx context.Context, windowID uint32) {
	if h.ctrl == nil || windowID == 0 {
		return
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
		if !h.locked {
			h.mode = "display"
		}
		h.displayID = h.backend.MainDisplayID()
		if h.displayID == 0 && len(h.displays) > 0 {
			h.displayID = h.displays[0].DisplayID
		}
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
	text := truncateUTF8Runes(snap.Text, maxOutboundClipboardChars)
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

func (h *Host) lockLoop(ctx context.Context) {
	if h.ctrl == nil {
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
	if h.ctrl == nil || ctx.Err() != nil {
		return
	}
	isLocked, err := h.ctrl.LockStatus(ctx)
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
		h.exitLockedStateLocked()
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
	oldStream := h.stream
	h.stream = nil
	h.mu.Unlock()

	// Pause SCStream and watchdog cleanly while locked.
	h.watchdog.SetActive(false)
	if oldStream != nil {
		oldStream.Stop()
	}

	_ = h.sendStatus("")
	h.startLockCaptureLoopLocked(parentCtx)
}

func (h *Host) exitLockedStateLocked() {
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
	clear(raw)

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
	_ = h.ctrl.LockNow(ctx)
	h.syncLockState(ctx)
}
