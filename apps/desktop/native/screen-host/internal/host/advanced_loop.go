package host

import (
	"context"
	"errors"
	"math"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

// VirtualDisplayController abstracts the short-lived `--virtual-display-helper`
// subprocess manager for Host and deterministic unit tests.
type VirtualDisplayController interface {
	Enable(ctx context.Context, req vdisplay.Request) (vdisplay.Info, error)
	Disable() error
	Active() (vdisplay.Info, bool)
}

// PrivacyCurtainController abstracts the independent `--privacy-curtain-helper`
// subprocess & checkerboard self-proof manager for Host and unit tests.
type PrivacyCurtainController interface {
	Enable(ctx context.Context) ipc.PrivacyStatus
	Heartbeat() bool
	Disable(reason string) ipc.PrivacyStatus
	OnHostLocked() (bool, ipc.PrivacyStatus)
	Status() ipc.PrivacyStatus
}

func (h *Host) snapshotWindowBounds(ctx context.Context) []vdisplay.WindowBounds {
	if h.ctrl != nil {
		wins, err := h.ctrl.WindowsList(ctx)
		if err == nil {
			out := make([]vdisplay.WindowBounds, 0, len(wins))
			for _, w := range wins {
				out = append(out, vdisplay.WindowBounds{
					ID:        w.ID,
					PID:       w.PID,
					DisplayID: w.DisplayID,
					Bounds: vdisplay.Rect{
						X: w.Bounds.X,
						Y: w.Bounds.Y,
						W: w.Bounds.Width,
						H: w.Bounds.Height,
					},
					Focused: w.Focused,
				})
			}
			return out
		}
	}
	return vdisplay.SnapshotWindows()
}

func (h *Host) applyWindowMovePlan(ctx context.Context, plan map[int32]map[uint32]vdisplay.Rect) {
	if len(plan) == 0 {
		return
	}
	if h.ctrl != nil {
		for pid, frames := range plan {
			for wid, r := range frames {
				_ = h.ctrl.MoveWindow(ctx, pid, wid, ipc.Rect{
					X:      r.X,
					Y:      r.Y,
					Width:  r.W,
					Height: r.H,
				})
			}
		}
		return
	}
	vdisplay.MoveWindows(plan)
}

func (h *Host) mainDisplayRectLocked() vdisplay.Rect {
	mainID := h.backend.MainDisplayID()
	for _, d := range h.displays {
		if d.DisplayID == mainID {
			if d.Frame.W > 0 && d.Frame.H > 0 {
				return vdisplay.Rect{X: d.Frame.X, Y: d.Frame.Y, W: d.Frame.W, H: d.Frame.H}
			}
			return vdisplay.Rect{X: 0, Y: 0, W: float64(d.Width), H: float64(d.Height)}
		}
	}
	if len(h.displays) > 0 {
		d := h.displays[0]
		if d.Frame.W > 0 && d.Frame.H > 0 {
			return vdisplay.Rect{X: d.Frame.X, Y: d.Frame.Y, W: d.Frame.W, H: d.Frame.H}
		}
		return vdisplay.Rect{X: 0, Y: 0, W: float64(d.Width), H: float64(d.Height)}
	}
	return vdisplay.Rect{X: 0, Y: 0, W: 1920, H: 1080}
}

func (h *Host) refreshDisplaysLocked(activePhone *vdisplay.Info) {
	displays, err := h.backend.ListDisplays()
	if err == nil && len(displays) > 0 {
		h.displays = displays
	}
	if activePhone == nil {
		return
	}
	found := false
	for i := range h.displays {
		if h.displays[i].DisplayID == activePhone.DisplayID {
			h.displays[i].Name = activePhone.Name
			found = true
			break
		}
	}
	if !found {
		h.displays = append(h.displays, capture.DisplayInfo{
			DisplayID: activePhone.DisplayID,
			Name:      activePhone.Name,
			Width:     int(math.Round(activePhone.Width)),
			Height:    int(math.Round(activePhone.Height)),
			Scale:     activePhone.Scale,
			Primary:   activePhone.Alone,
			Frame: capture.CGRect{
				X: activePhone.X,
				Y: activePhone.Y,
				W: activePhone.Width,
				H: activePhone.Height,
			},
		})
	}
}

func (h *Host) handlePhoneDisplay(ctx context.Context, viewerID string, cmd ipc.PhoneDisplayCommand) {
	h.vdOpMu.Lock()
	defer h.vdOpMu.Unlock()

	if h.vdMgr == nil || !h.vdSupported {
		h.mu.Lock()
		h.phoneError = "virtual_display_unsupported"
		h.mu.Unlock()
		_ = h.sendStatus(viewerID)
		return
	}

	if !cmd.Enabled {
		h.disablePhoneDisplayLocked(ctx, true)
		return
	}

	h.mu.Lock()
	closed := h.closed
	locked := h.locked
	hasSnapshot := len(h.vdPreSnapshot) > 0
	prevDisp := h.displayID
	hadPhone := h.phoneInfo != nil
	h.mu.Unlock()
	if closed || locked {
		_ = h.sendStatus(viewerID)
		return
	}

	// Snapshot existing windows before creating the virtual display so teardown
	// can evacuate virtual-display windows and restore drifted positions.
	if !hasSnapshot {
		snap := h.snapshotWindowBounds(ctx)
		h.mu.Lock()
		if len(h.vdPreSnapshot) == 0 {
			h.vdPreSnapshot = snap
		}
		if !hadPhone && prevDisp != 0 {
			h.prePhoneDisplayID = prevDisp
		}
		h.mu.Unlock()
	}

	info, err := h.vdMgr.Enable(ctx, vdisplay.Request{
		Width:  cmd.Width,
		Height: cmd.Height,
		Scale:  cmd.Scale,
	})
	if err != nil {
		h.mu.Lock()
		h.phoneError = err.Error()
		if h.phoneInfo == nil {
			h.vdPreSnapshot = nil
		}
		h.mu.Unlock()
		_ = h.sendStatus("")
		return
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		_ = h.vdMgr.Disable()
		return
	}
	infoCopy := info
	h.phoneInfo = &infoCopy
	h.phoneError = ""
	h.refreshDisplaysLocked(&infoCopy)
	h.displayID = infoCopy.DisplayID
	h.windowID = 0
	h.selectedWindow = nil
	if h.locked {
		h.prevModeBeforeLock = "phone"
	} else {
		h.mode = "phone"
	}
	h.recomputeTargetSizeForCurrentSourceLocked()
	hasPerm := h.hasScreenPerm
	isLocked := h.locked
	preSnap := append([]vdisplay.WindowBounds(nil), h.vdPreSnapshot...)
	h.mu.Unlock()

	if hasPerm && !isLocked {
		if err := h.restartCaptureLocked(true); err != nil && !errors.Is(err, errCaptureSuperseded) {
			// Cleanly roll back the virtual display so mode="phone" / phoneDisplay.active=true
			// never point at an uncapturable display.
			phoneErr := err.Error()
			h.disablePhoneDisplayLocked(ctx, true)
			h.mu.Lock()
			if !h.closed {
				h.phoneError = phoneErr
			}
			closedNow := h.closed
			h.mu.Unlock()
			if !closedNow {
				_ = h.sendStatus("")
			}
			return
		}
	}
	if !isLocked {
		h.bringFrontWindowToPhone(ctx, infoCopy, preSnap)
	}
	h.refreshAndBroadcastWindows(ctx)
	_ = h.sendStatus("")
}

func (h *Host) bringFrontWindowToPhone(ctx context.Context, phone vdisplay.Info, preSnap []vdisplay.WindowBounds) {
	if phone.Alone || phone.Width <= 0 || phone.Height <= 0 {
		return
	}
	vdRect := vdisplay.Rect{X: phone.X, Y: phone.Y, W: phone.Width, H: phone.Height}
	if liveRect, ok := vdisplay.ProbeLiveBounds(ctx, phone.DisplayID); ok && liveRect.W > 0 && liveRect.H > 0 {
		vdRect = liveRect
	}
	curWins := h.snapshotWindowBounds(ctx)
	// Preserve pre-enable focused window hint if display creation briefly dropped focus.
	focusedPreID := uint32(0)
	for _, w := range preSnap {
		if w.Focused {
			focusedPreID = w.ID
			break
		}
	}
	if focusedPreID != 0 {
		hasCurFocus := false
		for _, w := range curWins {
			if w.Focused {
				hasCurFocus = true
				break
			}
		}
		if !hasCurFocus {
			for i := range curWins {
				if curWins[i].ID == focusedPreID {
					curWins[i].Focused = true
					break
				}
			}
		}
	}
	win, target, ok := vdisplay.SelectFrontWindowToBring(curWins, phone.DisplayID, vdRect)
	if !ok {
		return
	}
	h.applyWindowMovePlan(ctx, map[int32]map[uint32]vdisplay.Rect{
		win.PID: {win.ID: target},
	})
	if h.ctrl != nil {
		_, _ = h.ctrl.FocusWindow(ctx, win.ID)
	}
}

func (h *Host) moveWindowOntoPhoneDisplay(ctx context.Context, expectedDisplayID uint32, windowID uint32) {
	if expectedDisplayID == 0 || windowID == 0 {
		return
	}
	h.vdOpMu.Lock()
	defer h.vdOpMu.Unlock()

	h.mu.Lock()
	if h.closed || h.locked || h.mode != "phone" || h.phoneInfo == nil || h.phoneInfo.DisplayID != expectedDisplayID {
		h.mu.Unlock()
		return
	}
	phone := *h.phoneInfo
	h.mu.Unlock()

	if phone.Alone || phone.Width <= 0 || phone.Height <= 0 {
		return
	}
	vdRect := vdisplay.Rect{X: phone.X, Y: phone.Y, W: phone.Width, H: phone.Height}
	if liveRect, ok := vdisplay.ProbeLiveBounds(ctx, phone.DisplayID); ok && liveRect.W > 0 && liveRect.H > 0 {
		vdRect = liveRect
	}
	curWins := h.snapshotWindowBounds(ctx)
	var matched *vdisplay.WindowBounds
	for i := range curWins {
		if curWins[i].ID == windowID {
			cp := curWins[i]
			matched = &cp
			break
		}
	}
	if matched == nil {
		return
	}
	target, shouldMove := vdisplay.ComputeMoveOntoRect(*matched, phone.DisplayID, vdRect)
	if !shouldMove {
		return
	}
	// Re-check virtual display liveness under h.mu and record pre-move bounds in
	// vdPreSnapshot before moving so a concurrent teardown/lock can never leave
	// the window stranded at destroyed off-screen virtual display coordinates.
	h.mu.Lock()
	if h.closed || h.locked || h.mode != "phone" || h.phoneInfo == nil || h.phoneInfo.DisplayID != phone.DisplayID {
		h.mu.Unlock()
		return
	}
	known := false
	for _, s := range h.vdPreSnapshot {
		if s.ID == matched.ID {
			known = true
			break
		}
	}
	if !known {
		h.vdPreSnapshot = append(h.vdPreSnapshot, *matched)
	}
	h.mu.Unlock()

	h.applyWindowMovePlan(ctx, map[int32]map[uint32]vdisplay.Rect{
		matched.PID: {matched.ID: target},
	})
}

// disablePhoneDisplayLocked evacuates windows off the virtual display, destroys
// the `--virtual-display-helper` subprocess, restores pre-snapshot window bounds,
// and switches capture back to the physical display.
// Callers MUST hold h.vdOpMu.
func (h *Host) disablePhoneDisplayLocked(ctx context.Context, restartCapture bool) {
	h.mu.Lock()
	phone := h.phoneInfo
	preSnap := append([]vdisplay.WindowBounds(nil), h.vdPreSnapshot...)
	mainRect := h.mainDisplayRectLocked()
	restoreDisp := h.prePhoneDisplayID
	h.mu.Unlock()

	// Step 1: Move windows currently on the virtual display back to main / original bounds
	// BEFORE destroying the virtual display. Query live bounds (plus DisplayID matching)
	// so windows are never missed if WindowServer shifted the display after slot rotation.
	if phone != nil && !phone.Alone {
		vdRect := vdisplay.Rect{X: phone.X, Y: phone.Y, W: phone.Width, H: phone.Height}
		if liveRect, ok := vdisplay.ProbeLiveBounds(ctx, phone.DisplayID); ok && liveRect.W > 0 && liveRect.H > 0 {
			vdRect = liveRect
		}
		curWins := h.snapshotWindowBounds(ctx)
		evacPlan := vdisplay.ComputeEvacuatePlan(curWins, preSnap, phone.DisplayID, vdRect, mainRect)
		h.applyWindowMovePlan(ctx, evacPlan)
	}

	// Step 2: Destroy the virtual display subprocess (stdin EOF -> <= 1.5s teardown).
	if h.vdMgr != nil {
		_ = h.vdMgr.Disable()
	}

	// Step 3: Restore any remaining drifted windows from the pre-virtual-display snapshot.
	if len(preSnap) > 0 {
		afterWins := h.snapshotWindowBounds(ctx)
		restorePlan := vdisplay.ComputeRestorePlan(preSnap, afterWins)
		h.applyWindowMovePlan(ctx, restorePlan)
	}

	h.mu.Lock()
	h.phoneInfo = nil
	h.phoneError = ""
	h.vdPreSnapshot = nil
	h.prePhoneDisplayID = 0
	h.refreshDisplaysLocked(nil)

	if restoreDisp == 0 || (phone != nil && restoreDisp == phone.DisplayID) {
		restoreDisp = h.backend.MainDisplayID()
	}
	if restoreDisp == 0 && len(h.displays) > 0 {
		restoreDisp = h.displays[0].DisplayID
	}
	if phone != nil && h.displayID == phone.DisplayID {
		h.displayID = restoreDisp
	}
	if h.mode == "phone" {
		h.mode = "display"
	}
	if h.prevModeBeforeLock == "phone" {
		h.prevModeBeforeLock = "display"
	}
	h.recomputeTargetSizeForCurrentSourceLocked()
	shouldRestart := restartCapture && !h.closed && !h.locked && h.hasScreenPerm
	closed := h.closed
	h.mu.Unlock()

	if shouldRestart {
		_ = h.restartCaptureLocked(true)
	}
	if !closed {
		h.refreshAndBroadcastWindows(ctx)
		_ = h.sendStatus("")
	}
}

func (h *Host) onVirtualDisplayExited(info vdisplay.Info) {
	h.vdOpMu.Lock()
	defer h.vdOpMu.Unlock()

	h.mu.Lock()
	if h.closed || h.phoneInfo == nil || h.phoneInfo.DisplayID != info.DisplayID {
		h.mu.Unlock()
		return
	}
	preSnap := append([]vdisplay.WindowBounds(nil), h.vdPreSnapshot...)
	restoreDisp := h.prePhoneDisplayID
	h.phoneInfo = nil
	h.vdPreSnapshot = nil
	h.prePhoneDisplayID = 0
	h.refreshDisplaysLocked(nil)
	if restoreDisp == 0 || restoreDisp == info.DisplayID {
		restoreDisp = h.backend.MainDisplayID()
	}
	if restoreDisp == 0 && len(h.displays) > 0 {
		restoreDisp = h.displays[0].DisplayID
	}
	if h.displayID == info.DisplayID {
		h.displayID = restoreDisp
	}
	if h.mode == "phone" {
		h.mode = "display"
	}
	if h.prevModeBeforeLock == "phone" {
		h.prevModeBeforeLock = "display"
	}
	h.recomputeTargetSizeForCurrentSourceLocked()
	hasPerm := h.hasScreenPerm
	locked := h.locked
	h.mu.Unlock()

	if len(preSnap) > 0 {
		ctx := context.Background()
		afterWins := h.snapshotWindowBounds(ctx)
		h.applyWindowMovePlan(ctx, vdisplay.ComputeRestorePlan(preSnap, afterWins))
	}
	if hasPerm && !locked {
		_ = h.restartCaptureLocked(true)
	}
	_ = h.sendStatus("")
}

func (h *Host) handlePrivacyScreen(ctx context.Context, _ string, cmd ipc.PrivacyScreenCommand, meta *ipc.CommandMeta) {
	if h.privMgr == nil {
		_ = h.sendStatus("")
		return
	}
	// Renew-only heartbeat from Supervisor: NEVER raises a lowered curtain.
	if meta != nil && meta.PrivacyHeartbeat {
		h.privMgr.Heartbeat()
		return
	}

	h.privOpMu.Lock()
	defer h.privOpMu.Unlock()

	h.mu.Lock()
	closed := h.closed
	locked := h.locked
	h.mu.Unlock()
	if closed {
		return
	}

	if cmd.On {
		if locked {
			_ = h.sendStatus("")
			return
		}
		_ = h.privMgr.Enable(ctx)
		h.mu.Lock()
		closedAfter := h.closed
		h.mu.Unlock()
		if closedAfter {
			_ = h.privMgr.Disable("host_closed")
			return
		}
		_ = h.sendStatus("")
		return
	}

	_ = h.privMgr.Disable("viewer_requested")
	_ = h.sendStatus("")
}

func (h *Host) handlePrivacyHeartbeat() {
	if h.privMgr != nil {
		h.privMgr.Heartbeat()
	}
}

func (h *Host) onPrivacyStateChanged(_ ipc.PrivacyStatus) {
	h.mu.Lock()
	closed := h.closed
	h.mu.Unlock()
	if !closed {
		_ = h.sendStatus("")
	}
}
