package vdisplay

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

const (
	helperReadyTimeout    = 14 * time.Second
	helperGracefulExit    = 1200 * time.Millisecond
	helperSigtermExit     = 400 * time.Millisecond
	helperSigkillExit     = 300 * time.Millisecond
	defaultDisplayGoneMax = 1500 * time.Millisecond
)

type runningHelper struct {
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	doneCh      chan struct{}
	info        Info
	slot        int
	releaseOnce sync.Once
}

// Manager owns the short-lived `--virtual-display-helper` child process.
// It never creates a CGVirtualDisplay inside the main host process.
type Manager struct {
	mu          sync.Mutex
	slots       *SlotManager
	current     *runningHelper
	buildCmd    func(req Request, slot int) (*exec.Cmd, error)
	isOnline    func(displayID uint32) bool
	probeBounds func(ctx context.Context, displayID uint32) (Rect, bool)
	onExited    func(info Info)
	settleMs    int
}

// ManagerOptions customizes Manager behavior (primarily for testing).
type ManagerOptions struct {
	BuildCmd    func(req Request, slot int) (*exec.Cmd, error)
	IsOnline    func(displayID uint32) bool
	ProbeBounds func(ctx context.Context, displayID uint32) (Rect, bool)
	OnExited    func(info Info)
	SettleMs    int
}

// NewManager constructs a virtual display Manager.
func NewManager(opts ManagerOptions) *Manager {
	m := &Manager{
		slots:       NewSlotManager(),
		isOnline:    opts.IsOnline,
		probeBounds: opts.ProbeBounds,
		onExited:    opts.OnExited,
		settleMs:    opts.SettleMs,
	}
	if m.isOnline == nil {
		m.isOnline = DisplayOnline
	}
	if m.probeBounds == nil {
		m.probeBounds = ProbeLiveBounds
	}
	if opts.BuildCmd != nil {
		m.buildCmd = opts.BuildCmd
	} else {
		m.buildCmd = m.defaultBuildCmd
	}
	return m
}

func (m *Manager) defaultBuildCmd(req Request, slot int) (*exec.Cmd, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("resolve executable for virtual display helper: %w", err)
	}
	w, h := float64(req.Width), float64(req.Height)
	if w <= 0 || h <= 0 {
		w, h = DefaultPhoneWidth, DefaultPhoneHeight
	}
	scale := NormalizeScale(req.Scale)
	args := []string{
		HelperArg,
		"--w", fmt.Sprintf("%.0f", w),
		"--h", fmt.Sprintf("%.0f", h),
		"--scale", fmt.Sprintf("%.0f", scale),
		"--slot", fmt.Sprintf("%d", slot),
	}
	if m.settleMs > 0 {
		args = append(args, "--settle-ms", fmt.Sprintf("%d", m.settleMs))
	}
	return exec.Command(exe, args...), nil
}

// Active returns the currently active virtual display info, if any.
func (m *Manager) Active() (Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.current == nil {
		return Info{}, false
	}
	return m.current.info, true
}

// Enable starts (or replaces) the virtual display helper matching req.
func (m *Manager) Enable(ctx context.Context, req Request) (Info, error) {
	wantW, wantH, wantScale := ComputeSize(float64(req.Width), float64(req.Height), req.Scale)

	m.mu.Lock()
	if m.current != nil {
		cur := m.current.info
		if int(cur.Width+0.5) == wantW && int(cur.Height+0.5) == wantH && cur.Scale == wantScale {
			m.mu.Unlock()
			return cur, nil
		}
	}
	m.mu.Unlock()

	slot, err := m.slots.Acquire()
	if err != nil {
		return Info{}, err
	}

	cmd, err := m.buildCmd(req, slot)
	if err != nil {
		m.slots.Release(slot)
		return Info{}, err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		m.slots.Release(slot)
		return Info{}, fmt.Errorf("virtual display helper stdin: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdin.Close()
		m.slots.Release(slot)
		return Info{}, fmt.Errorf("virtual display helper stdout: %w", err)
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		m.slots.Release(slot)
		return Info{}, fmt.Errorf("start virtual display helper: %w", err)
	}
	_ = stdoutW.Close()

	doneCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(doneCh)
	}()

	type readyRes struct {
		info Info
		err  error
	}
	readyCh := make(chan readyRes, 1)
	go func() {
		sc := bufio.NewScanner(stdoutR)
		sc.Buffer(make([]byte, 8*1024), 64*1024)
		if !sc.Scan() {
			err := sc.Err()
			if err == nil {
				err = errors.New("virtual display helper exited before ready")
			}
			_ = stdoutR.Close()
			readyCh <- readyRes{err: err}
			return
		}
		line := append([]byte(nil), sc.Bytes()...)
		_ = stdoutR.Close()
		var info Info
		if err := json.Unmarshal(line, &info); err != nil {
			readyCh <- readyRes{err: fmt.Errorf("decode virtual display helper ready: %w", err)}
			return
		}
		if info.Error != "" {
			readyCh <- readyRes{err: errors.New(info.Error)}
			return
		}
		if info.DisplayID == 0 {
			readyCh <- readyRes{err: errors.New("virtual display helper returned displayId 0")}
			return
		}
		readyCh <- readyRes{info: info}
	}()

	h := &runningHelper{
		cmd:    cmd,
		stdin:  stdin,
		doneCh: doneCh,
		slot:   slot,
	}

	waitCtx, cancel := context.WithTimeout(ctx, helperReadyTimeout)
	defer cancel()

	var ready Info
	select {
	case <-waitCtx.Done():
		m.terminateHelper(h)
		m.slots.Release(slot)
		return Info{}, fmt.Errorf("virtual display helper ready timeout: %w", waitCtx.Err())
	case res := <-readyCh:
		if res.err != nil {
			m.terminateHelper(h)
			m.slots.Release(slot)
			return Info{}, res.err
		}
		ready = res.info
	}

	h.info = ready

	m.mu.Lock()
	prev := m.current
	m.current = h
	m.mu.Unlock()

	// Monitor unexpected helper exit (e.g. external SIGKILL).
	go func() {
		<-h.doneCh
		m.mu.Lock()
		wasCurrent := m.current == h
		exitInfo := h.info
		if wasCurrent {
			m.current = nil
		}
		m.mu.Unlock()
		h.releaseOnce.Do(func() { m.slots.Release(h.slot) })
		if wasCurrent && m.onExited != nil {
			m.onExited(exitInfo)
		}
	}()

	// Tear down the replaced helper cleanly after the new display is up, then
	// refresh the surviving display's live bounds because WindowServer shifts
	// the replacement slot back toward Main once the outgoing slot vanishes.
	if prev != nil {
		m.terminateHelper(prev)
		prev.releaseOnce.Do(func() { m.slots.Release(prev.slot) })
		m.waitDisplayGone(prev.info.DisplayID, defaultDisplayGoneMax)
		if m.probeBounds != nil {
			if live, ok := m.probeBounds(ctx, ready.DisplayID); ok && live.W > 0 && live.H > 0 {
				ready.X = live.X
				ready.Y = live.Y
				ready.Width = live.W
				ready.Height = live.H
				m.mu.Lock()
				if m.current == h {
					h.info = ready
				}
				m.mu.Unlock()
			}
		}
	}

	return ready, nil
}

// Disable cleanly shuts down the active virtual display helper and waits for
// the virtual display to disappear from CoreGraphics (<= 1.5s).
func (m *Manager) Disable() error {
	m.mu.Lock()
	h := m.current
	m.current = nil
	m.mu.Unlock()
	if h == nil {
		return nil
	}
	m.terminateHelper(h)
	h.releaseOnce.Do(func() { m.slots.Release(h.slot) })
	m.waitDisplayGone(h.info.DisplayID, defaultDisplayGoneMax)
	return nil
}

func (m *Manager) terminateHelper(h *runningHelper) {
	if h == nil {
		return
	}
	_ = h.stdin.Close()
	select {
	case <-h.doneCh:
		return
	case <-time.After(helperGracefulExit):
	}
	if h.cmd.Process != nil {
		_ = h.cmd.Process.Signal(syscall.SIGTERM)
	}
	select {
	case <-h.doneCh:
		return
	case <-time.After(helperSigtermExit):
	}
	if h.cmd.Process != nil {
		_ = h.cmd.Process.Kill()
	}
	select {
	case <-h.doneCh:
	case <-time.After(helperSigkillExit):
	}
}

func (m *Manager) waitDisplayGone(displayID uint32, timeout time.Duration) {
	if displayID == 0 || m.isOnline == nil {
		return
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !m.isOnline(displayID) {
			return
		}
		time.Sleep(40 * time.Millisecond)
	}
}
