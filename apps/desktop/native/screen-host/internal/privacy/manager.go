package privacy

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

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

const (
	helperStartTimeout  = 5 * time.Second
	helperRaiseTimeout  = 3 * time.Second
	probeSettleDelay    = 140 * time.Millisecond
	probeControlRetries = 4
	probeRetryGap       = 100 * time.Millisecond
	lowerGracefulWait   = 800 * time.Millisecond
	lowerSigtermWait    = 400 * time.Millisecond
)

// HelperCommand is sent as a JSON line from Manager to `--privacy-curtain-helper`.
type HelperCommand struct {
	Cmd    string `json:"cmd"` // "raise" | "heartbeat" | "lower"
	Reason string `json:"reason,omitempty"`
}

// HelperEvent is emitted as a JSON line from `--privacy-curtain-helper` to Manager.
type HelperEvent struct {
	Event          string          `json:"event"` // "ready" | "raised" | "lowered" | "error"
	WindowIDs      []uint32        `json:"windowIds,omitempty"`
	ProbeDisplayID uint32          `json:"probeDisplayId,omitempty"`
	ProbeRect      *capture.CGRect `json:"probeRect,omitempty"`
	EscTapMode     string          `json:"escTapMode,omitempty"`
	StoleFocus     bool            `json:"stoleFocus,omitempty"`
	Reason         string          `json:"reason,omitempty"`
}

// ProofResult records the dual-pass 4x4 checkerboard self-proof measurements.
type ProofResult struct {
	ControlMatched  int
	ExcludedMatched int
	TotalCells      int
	WindowIDs       []uint32
	EscTapMode      string
	StoleFocus      bool
}

type helperProc struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	writeMu  sync.Mutex
	eventsCh chan HelperEvent
	doneCh   chan struct{}
	winIDs   []uint32
}

func (p *helperProc) send(cmd HelperCommand) error {
	raw, err := json.Marshal(cmd)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, err = p.stdin.Write(raw)
	return err
}

// Manager coordinates the independent `--privacy-curtain-helper` subprocess,
// global capture window exclusion, dual-pass 4x4 checkerboard self-proof,
// heartbeat renewal, and asynchronous escape notifications.
type Manager struct {
	mu            sync.Mutex
	state         string // "off" | "proving" | "on" | "unsupported"
	supported     bool
	reason        string
	ttl           time.Duration
	escHold       time.Duration
	lastProof     *ProofResult
	proc          *helperProc
	provingProc   *helperProc
	provingCancel context.CancelFunc
	settleDelay   time.Duration
	buildCmd      func(ttl, escHold time.Duration) (*exec.Cmd, error)
	setExcluded   func(ids []uint32) error
	probePatch    func(displayID uint32, rect capture.CGRect, outW, outH int, useExclusions bool) ([]byte, error)
	isLocked      func() bool
	onStateChange func(ipc.PrivacyStatus)
}

// ManagerOptions customizes Manager dependencies (primarily for testing).
type ManagerOptions struct {
	TTL           time.Duration
	EscHold       time.Duration
	SettleDelay   time.Duration
	Supported     *bool
	BuildCmd      func(ttl, escHold time.Duration) (*exec.Cmd, error)
	SetExcluded   func(ids []uint32) error
	ProbePatch    func(displayID uint32, rect capture.CGRect, outW, outH int, useExclusions bool) ([]byte, error)
	IsLocked      func() bool
	OnStateChange func(ipc.PrivacyStatus)
}

// NewManager constructs a privacy curtain Manager.
func NewManager(opts ManagerOptions) *Manager {
	ttl := opts.TTL
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	escHold := opts.EscHold
	if escHold <= 0 {
		escHold = DefaultEscHold
	}
	settle := opts.SettleDelay
	if settle <= 0 {
		settle = probeSettleDelay
	}
	supported := Available()
	if opts.Supported != nil {
		supported = *opts.Supported
	}
	state := "off"
	reason := ""
	if !supported {
		state = "unsupported"
		reason = "unsupported_platform"
	}

	m := &Manager{
		state:         state,
		supported:     supported,
		reason:        reason,
		ttl:           ttl,
		escHold:       escHold,
		settleDelay:   settle,
		setExcluded:   opts.SetExcluded,
		probePatch:    opts.ProbePatch,
		isLocked:      opts.IsLocked,
		onStateChange: opts.OnStateChange,
	}
	if m.setExcluded == nil {
		m.setExcluded = capture.SetExcludedWindows
	}
	if m.probePatch == nil {
		m.probePatch = capture.ProbeDisplayPatch
	}
	if m.isLocked == nil {
		m.isLocked = IsScreenLocked
	}
	if opts.BuildCmd != nil {
		m.buildCmd = opts.BuildCmd
	} else {
		m.buildCmd = m.defaultBuildCmd
	}
	return m
}

func (m *Manager) defaultBuildCmd(ttl, escHold time.Duration) (*exec.Cmd, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("resolve executable for privacy curtain helper: %w", err)
	}
	return exec.Command(
		exe,
		HelperArg,
		"--ttl-ms", fmt.Sprintf("%d", ttl.Milliseconds()),
		"--esc-hold-ms", fmt.Sprintf("%d", escHold.Milliseconds()),
	), nil
}

// Status returns the current wire-ready ScreenPrivacyStatus snapshot.
func (m *Manager) Status() ipc.PrivacyStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return ipc.PrivacyStatus{
		State:     m.state,
		Supported: m.supported,
		TTLMs:     int(m.ttl.Milliseconds()),
		Reason:    m.reason,
	}
}

// LastProof returns the most recent checkerboard self-proof metrics, if any.
func (m *Manager) LastProof() *ProofResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastProof == nil {
		return nil
	}
	cp := *m.lastProof
	cp.WindowIDs = append([]uint32(nil), cp.WindowIDs...)
	return &cp
}

// Enable runs the mandatory 2-stage 4x4 checkerboard self-proof and raises the
// privacy curtain ONLY after verifying control=16/16 and excluded=0/16.
// If any proof step fails, all panels are destroyed, exclusions cleared, and
// status honestly transitions to `unsupported`.
func (m *Manager) Enable(ctx context.Context) ipc.PrivacyStatus {
	m.mu.Lock()
	if !m.supported || m.state == "unsupported" {
		st := m.statusLocked()
		m.mu.Unlock()
		return st
	}
	if m.isLocked() {
		m.state = "off"
		m.reason = "screen_locked"
		st := m.statusLocked()
		m.mu.Unlock()
		return st
	}
	if m.state == "on" && m.proc != nil {
		p := m.proc
		st := m.statusLocked()
		m.mu.Unlock()
		_ = p.send(HelperCommand{Cmd: "heartbeat"})
		return st
	}
	if m.state == "proving" {
		st := m.statusLocked()
		m.mu.Unlock()
		return st
	}
	proveCtx, proveCancel := context.WithCancel(ctx)
	m.state = "proving"
	m.reason = ""
	m.provingCancel = proveCancel
	m.provingProc = nil
	m.mu.Unlock()

	defer func() {
		proveCancel()
		m.mu.Lock()
		m.provingCancel = nil
		m.provingProc = nil
		m.mu.Unlock()
	}()

	isAborted := func() (bool, string) {
		if m.isLocked() {
			return true, "screen_locked"
		}
		m.mu.Lock()
		st := m.state
		r := m.reason
		m.mu.Unlock()
		if st != "proving" {
			if r == "" {
				r = "proof_cancelled"
			}
			return true, r
		}
		if proveCtx.Err() != nil {
			return true, "proof_cancelled"
		}
		return false, ""
	}

	proc, readyEv, err := m.spawnHelper(proveCtx)
	if err != nil {
		if aborted, reason := isAborted(); aborted {
			m.abortToOff(reason, nil)
			return m.Status()
		}
		// Transient environment/process errors revert to retryable `off`;
		// only a true 4x4 checkerboard self-proof failure latches `unsupported`.
		if err.Error() == "screen_locked" || err.Error() == "no_physical_screen" {
			m.abortToOff(err.Error(), nil)
			return m.Status()
		}
		m.abortToOff(fmt.Sprintf("helper_start_failed:%v", err), nil)
		return m.Status()
	}

	m.mu.Lock()
	if m.state != "proving" || proveCtx.Err() != nil {
		r := m.reason
		m.mu.Unlock()
		if r == "" {
			r = "proof_cancelled"
		}
		m.abortToOff(r, proc)
		return m.Status()
	}
	m.provingProc = proc
	m.mu.Unlock()

	if len(readyEv.WindowIDs) == 0 || readyEv.ProbeDisplayID == 0 || readyEv.ProbeRect == nil {
		m.abortToOff("helper_missing_probe_metadata", proc)
		return m.Status()
	}

	// Wait briefly for WindowServer to composite the transparent probe panel.
	select {
	case <-time.After(m.settleDelay):
	case <-proveCtx.Done():
		_, reason := isAborted()
		m.abortToOff(reason, proc)
		return m.Status()
	}
	if aborted, reason := isAborted(); aborted {
		m.abortToOff(reason, proc)
		return m.Status()
	}

	// Stage 1 (Control pass, NOT excluded): confirm probe is visible on screen (16/16).
	var ctrlEval CheckerboardEval
	var ctrlErr error
	for attempt := 0; attempt < probeControlRetries; attempt++ {
		if aborted, reason := isAborted(); aborted {
			m.abortToOff(reason, proc)
			return m.Status()
		}
		var px []byte
		px, ctrlErr = m.probePatch(readyEv.ProbeDisplayID, *readyEv.ProbeRect, ProbeSide, ProbeSide, false)
		if ctrlErr == nil {
			ctrlEval = EvaluateCheckerboard(px, ProbeSide, ProbeSide)
			if ctrlEval.Detected {
				break
			}
		}
		select {
		case <-time.After(probeRetryGap):
		case <-proveCtx.Done():
			_, reason := isAborted()
			m.abortToOff(reason, proc)
			return m.Status()
		}
	}
	if aborted, reason := isAborted(); aborted {
		m.abortToOff(reason, proc)
		return m.Status()
	}
	if ctrlErr != nil {
		m.abortToOff(fmt.Sprintf("probe_control_read_failed:%v", ctrlErr), proc)
		return m.Status()
	}
	if !ctrlEval.Detected {
		return m.failUnsupported(
			fmt.Sprintf("checkerboard_control_mismatch:%d/%d", ctrlEval.MatchedCells, ctrlEval.TotalCells),
			proc,
		)
	}

	// Stage 2: register panel CGWindowIDs into global exclusion set & live SCStream filter.
	if err := m.setExcluded(readyEv.WindowIDs); err != nil {
		if aborted, reason := isAborted(); aborted {
			m.abortToOff(reason, proc)
			return m.Status()
		}
		m.abortToOff(fmt.Sprintf("exclude_windows_failed:%v", err), proc)
		return m.Status()
	}

	select {
	case <-time.After(m.settleDelay):
	case <-proveCtx.Done():
		_, reason := isAborted()
		m.abortToOff(reason, proc)
		return m.Status()
	}
	if aborted, reason := isAborted(); aborted {
		m.abortToOff(reason, proc)
		return m.Status()
	}

	// Stage 2 (Excluded pass): confirm 0/16 checkerboard cells visible in excluded capture.
	exclPx, exclErr := m.probePatch(readyEv.ProbeDisplayID, *readyEv.ProbeRect, ProbeSide, ProbeSide, true)
	if aborted, reason := isAborted(); aborted {
		m.abortToOff(reason, proc)
		return m.Status()
	}
	if exclErr != nil {
		m.abortToOff(fmt.Sprintf("probe_excluded_read_failed:%v", exclErr), proc)
		return m.Status()
	}
	exclEval := EvaluateCheckerboard(exclPx, ProbeSide, ProbeSide)
	if exclEval.MatchedCells != 0 {
		return m.failUnsupported(
			fmt.Sprintf("checkerboard_leaked_into_capture:%d/%d", exclEval.MatchedCells, exclEval.TotalCells),
			proc,
		)
	}

	// Final lock/abort check before sending "raise" so we never flash solid black over a locked screen.
	if aborted, reason := isAborted(); aborted {
		m.abortToOff(reason, proc)
		return m.Status()
	}

	// Proof succeeded (16/16 -> 0/16): raise solid black curtain!
	if err := proc.send(HelperCommand{Cmd: "raise"}); err != nil {
		if aborted, reason := isAborted(); aborted {
			m.abortToOff(reason, proc)
			return m.Status()
		}
		m.abortToOff(fmt.Sprintf("helper_raise_send_failed:%v", err), proc)
		return m.Status()
	}

	raiseTimer := time.NewTimer(helperRaiseTimeout)
	defer raiseTimer.Stop()
	for {
		select {
		case <-proveCtx.Done():
			_, reason := isAborted()
			m.abortToOff(reason, proc)
			return m.Status()
		case <-raiseTimer.C:
			if aborted, reason := isAborted(); aborted {
				m.abortToOff(reason, proc)
				return m.Status()
			}
			m.abortToOff("helper_raise_timeout", proc)
			return m.Status()
		case ev, ok := <-proc.eventsCh:
			if !ok {
				if aborted, reason := isAborted(); aborted {
					m.abortToOff(reason, proc)
					return m.Status()
				}
				m.abortToOff("helper_exited_during_raise", proc)
				return m.Status()
			}
			if ev.Event == "raised" {
				goto raisedOK
			}
			if ev.Event == "lowered" {
				reason := ev.Reason
				if reason == "" {
					reason = "lowered_during_raise"
				}
				m.abortToOff(reason, proc)
				return m.Status()
			}
			if ev.Event == "error" {
				if ev.Reason == "screen_locked" || ev.Reason == "no_physical_screen" {
					m.abortToOff(ev.Reason, proc)
					return m.Status()
				}
				m.abortToOff("helper_error:"+ev.Reason, proc)
				return m.Status()
			}
		}
	}

raisedOK:
	m.mu.Lock()
	if m.state != "proving" || m.isLocked() {
		r := m.reason
		m.mu.Unlock()
		if r == "" {
			r = "screen_locked"
		}
		m.abortToOff(r, proc)
		return m.Status()
	}
	m.provingProc = nil
	m.proc = proc
	m.state = "on"
	m.reason = ""
	m.lastProof = &ProofResult{
		ControlMatched:  ctrlEval.MatchedCells,
		ExcludedMatched: exclEval.MatchedCells,
		TotalCells:      ctrlEval.TotalCells,
		WindowIDs:       append([]uint32(nil), readyEv.WindowIDs...),
		EscTapMode:      readyEv.EscTapMode,
		StoleFocus:      readyEv.StoleFocus,
	}
	st := m.statusLocked()
	m.mu.Unlock()

	// Watch for asynchronous lower events (local_escape, ttl_expired, screen_locked, crash).
	go m.watchHelper(proc)

	return st
}

// Heartbeat renews the independent helper TTL ONLY if the curtain is currently on.
// It NEVER raises a lowered curtain (eliminating local_escape vs heartbeat races).
func (m *Manager) Heartbeat() bool {
	m.mu.Lock()
	p := m.proc
	on := m.state == "on" && p != nil
	m.mu.Unlock()
	if !on {
		return false
	}
	return p.send(HelperCommand{Cmd: "heartbeat"}) == nil
}

// Disable lowers the privacy curtain, terminates any live or proving helper, and clears capture exclusions.
// When already off with no helper running, preserves the existing lower reason (e.g. screen_locked/local_escape).
func (m *Manager) Disable(reason string) ipc.PrivacyStatus {
	if reason == "" {
		reason = "viewer_requested"
	}
	m.mu.Lock()
	p := m.proc
	prov := m.provingProc
	cancelProve := m.provingCancel
	m.proc = nil
	m.provingProc = nil
	wasActive := m.state == "on" || m.state == "proving" || p != nil || prov != nil
	if m.state != "unsupported" && wasActive {
		m.state = "off"
		m.reason = reason
	}
	st := m.statusLocked()
	m.mu.Unlock()

	if cancelProve != nil {
		cancelProve()
	}
	if p != nil {
		m.terminateProc(p, reason)
	}
	if prov != nil && prov != p {
		m.terminateProc(prov, reason)
	}
	if wasActive {
		_ = m.setExcluded(nil)
	}
	return st
}

// OnHostLocked immediately tears down any live or in-flight proving curtain and clears exclusions on lock.
// Unlocking NEVER auto-raises; a viewer must re-request and re-prove 4x4 checkerboard.
func (m *Manager) OnHostLocked() (changed bool, status ipc.PrivacyStatus) {
	m.mu.Lock()
	wasActive := m.state == "on" || m.state == "proving"
	p := m.proc
	prov := m.provingProc
	cancelProve := m.provingCancel
	m.proc = nil
	m.provingProc = nil
	if wasActive {
		m.state = "off"
		m.reason = "screen_locked"
	}
	st := m.statusLocked()
	m.mu.Unlock()

	if cancelProve != nil {
		cancelProve()
	}
	if p != nil {
		m.terminateProc(p, "screen_locked")
	}
	if prov != nil && prov != p {
		m.terminateProc(prov, "screen_locked")
	}
	if wasActive || p != nil || prov != nil {
		_ = m.setExcluded(nil)
	}
	return wasActive, st
}

func (m *Manager) statusLocked() ipc.PrivacyStatus {
	return ipc.PrivacyStatus{
		State:     m.state,
		Supported: m.supported,
		TTLMs:     int(m.ttl.Milliseconds()),
		Reason:    m.reason,
	}
}

func (m *Manager) failUnsupported(reason string, proc *helperProc) ipc.PrivacyStatus {
	if proc != nil {
		m.terminateProc(proc, "proof_failed")
	}
	_ = m.setExcluded(nil)

	m.mu.Lock()
	m.proc = nil
	m.state = "unsupported"
	m.supported = false
	m.reason = reason
	st := m.statusLocked()
	m.mu.Unlock()
	return st
}

func (m *Manager) abortToOff(reason string, proc *helperProc) {
	if proc != nil {
		m.terminateProc(proc, reason)
	}
	_ = m.setExcluded(nil)

	m.mu.Lock()
	if m.proc == proc {
		m.proc = nil
	}
	if m.state != "unsupported" {
		m.state = "off"
		m.reason = reason
	}
	m.mu.Unlock()
}

func (m *Manager) watchHelper(proc *helperProc) {
	lowerReason := ""
	for ev := range proc.eventsCh {
		if ev.Event == "lowered" && ev.Reason != "" {
			lowerReason = ev.Reason
		} else if ev.Event == "error" && ev.Reason != "" {
			lowerReason = ev.Reason
		}
	}
	<-proc.doneCh
	if lowerReason == "" {
		lowerReason = "helper_exited"
	}

	m.mu.Lock()
	if m.proc != proc {
		m.mu.Unlock()
		return
	}
	m.proc = nil
	if m.state != "unsupported" {
		m.state = "off"
		m.reason = lowerReason
	}
	st := m.statusLocked()
	cb := m.onStateChange
	m.mu.Unlock()

	_ = m.setExcluded(nil)
	if cb != nil {
		cb(st)
	}
}

func (m *Manager) spawnHelper(ctx context.Context) (*helperProc, HelperEvent, error) {
	cmd, err := m.buildCmd(m.ttl, m.escHold)
	if err != nil {
		return nil, HelperEvent{}, err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, HelperEvent{}, err
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdin.Close()
		return nil, HelperEvent{}, err
	}
	cmd.Stdout = stdoutW
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, HelperEvent{}, err
	}
	_ = stdoutW.Close()

	eventsCh := make(chan HelperEvent, 16)
	doneCh := make(chan struct{})
	go func() {
		defer close(eventsCh)
		sc := bufio.NewScanner(stdoutR)
		sc.Buffer(make([]byte, 8*1024), 64*1024)
		for sc.Scan() {
			var ev HelperEvent
			if json.Unmarshal(sc.Bytes(), &ev) == nil && ev.Event != "" {
				eventsCh <- ev
			}
		}
		_ = stdoutR.Close()
	}()
	go func() {
		_ = cmd.Wait()
		close(doneCh)
	}()

	proc := &helperProc{
		cmd:      cmd,
		stdin:    stdin,
		eventsCh: eventsCh,
		doneCh:   doneCh,
	}

	waitCtx, cancel := context.WithTimeout(ctx, helperStartTimeout)
	defer cancel()

	select {
	case <-waitCtx.Done():
		m.terminateProc(proc, "start_timeout")
		return nil, HelperEvent{}, waitCtx.Err()
	case ev, ok := <-eventsCh:
		if !ok {
			m.terminateProc(proc, "early_exit")
			return nil, HelperEvent{}, errors.New("privacy helper exited before ready")
		}
		if ev.Event == "error" {
			m.terminateProc(proc, "error")
			return nil, HelperEvent{}, errors.New(ev.Reason)
		}
		if ev.Event != "ready" {
			m.terminateProc(proc, "unexpected_event")
			return nil, HelperEvent{}, fmt.Errorf("unexpected initial privacy helper event %q", ev.Event)
		}
		proc.winIDs = append([]uint32(nil), ev.WindowIDs...)
		return proc, ev, nil
	}
}

func (m *Manager) terminateProc(p *helperProc, reason string) {
	if p == nil {
		return
	}
	_ = p.send(HelperCommand{Cmd: "lower", Reason: reason})
	_ = p.stdin.Close()
	select {
	case <-p.doneCh:
		return
	case <-time.After(lowerGracefulWait):
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Signal(syscall.SIGTERM)
	}
	select {
	case <-p.doneCh:
		return
	case <-time.After(lowerSigtermWait):
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	select {
	case <-p.doneCh:
	case <-time.After(300 * time.Millisecond):
	}
}
