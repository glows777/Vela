package control

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

const (
	// MaxResponseLineBytes caps NDJSON stdout lines from vela-screen-control (4 MiB for lock-screen JPEG).
	MaxResponseLineBytes = 4 * 1024 * 1024
	defaultCallTimeout = 5 * time.Second
	textChunkMaxRunes  = 256
	textChunkTimeout   = 10 * time.Second
	unlockCallTimeout  = 20 * time.Second
	gracefulExitWait     = 350 * time.Millisecond
	sigtermExitWait      = 1000 * time.Millisecond
)

// ErrClientClosed is returned when a call is attempted after Close().
var ErrClientClosed = errors.New("screen-control client closed")

type bridgeRequest struct {
	ID        uint64   `json:"id"`
	Op        string   `json:"op"`
	Action    string   `json:"action,omitempty"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
	DX        *float64 `json:"dx,omitempty"`
	DY        *float64 `json:"dy,omitempty"`
	Value     *float64 `json:"value,omitempty"`
	Axis      string   `json:"axis,omitempty"`
	Fresh     bool     `json:"fresh,omitempty"`
	DisplayID uint32   `json:"displayId,omitempty"`
	WindowID  uint32   `json:"windowId,omitempty"`
	Key       string   `json:"key,omitempty"`
	Modifiers []string `json:"modifiers,omitempty"`
	Text      *string  `json:"text,omitempty"`
	MaxWidth  int      `json:"maxWidth,omitempty"`
	Quality   float64  `json:"quality,omitempty"`
	Password  string   `json:"password,omitempty"`
}

type bridgeResponseData struct {
	Windows     []ipc.WindowSummary `json:"windows,omitempty"`
	Window      *ipc.WindowSummary  `json:"window,omitempty"`
	ChangeCount int                 `json:"changeCount,omitempty"`
	Transient   bool                `json:"transient,omitempty"`
	Text        *string             `json:"text,omitempty"`
	Locked      bool                `json:"locked,omitempty"`
	Width       int                 `json:"width,omitempty"`
	Height      int                 `json:"height,omitempty"`
	JPEGBase64  string              `json:"jpegBase64,omitempty"`
	Status      string              `json:"status,omitempty"`
	Message     string              `json:"message,omitempty"`
}

type bridgeResponse struct {
	ID    uint64              `json:"id"`
	OK    bool                `json:"ok"`
	Data  *bridgeResponseData `json:"data,omitempty"`
	Error string              `json:"error,omitempty"`
}

type childProc struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	doneCh chan struct{}
}

// StdioClient manages a persistent `vela-screen-control --stdio-bridge` child process.
// It auto-restarts on unexpected helper exits and tears down cleanly (stdin EOF -> SIGTERM -> SIGKILL).
type StdioClient struct {
	binaryPath string
	extraArgs  []string
	env        []string

	nextID atomic.Uint64

	// ioMu serializes NDJSON request/response round-trips over stdin/stdout so
	// concurrent callers never interleave lines and latency stays predictable.
	ioMu sync.Mutex

	mu      sync.Mutex
	closed  bool
	proc    *childProc
	scanner *bufio.Scanner
}

// NewStdioClient creates a new controller backed by `binaryPath --stdio-bridge`.
func NewStdioClient(binaryPath string, extraArgs ...string) *StdioClient {
	return &StdioClient{
		binaryPath: binaryPath,
		extraArgs:  append([]string(nil), extraArgs...),
	}
}

func (c *StdioClient) ensureStartedLocked() (*childProc, *bufio.Scanner, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, nil, ErrClientClosed
	}
	if c.proc != nil {
		select {
		case <-c.proc.doneCh:
			c.proc = nil
			c.scanner = nil
		default:
			return c.proc, c.scanner, nil
		}
	}

	args := append(append([]string(nil), c.extraArgs...), "--stdio-bridge")
	cmd := exec.Command(c.binaryPath, args...)
	if len(c.env) > 0 {
		cmd.Env = c.env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("screen-control stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, nil, fmt.Errorf("screen-control stdout pipe: %w", err)
	}
	// Discard helper stderr so transient OS logs never pollute host stderr or leak secrets.
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, nil, fmt.Errorf("start vela-screen-control: %w", err)
	}

	doneCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(doneCh)
	}()

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), MaxResponseLineBytes)

	p := &childProc{
		cmd:    cmd,
		stdin:  stdin,
		doneCh: doneCh,
	}
	c.proc = p
	c.scanner = sc
	return p, sc, nil
}

func (c *StdioClient) dropProc(target *childProc) {
	c.mu.Lock()
	if c.proc == target {
		c.proc = nil
		c.scanner = nil
	}
	c.mu.Unlock()
	if target != nil {
		terminateChild(target)
	}
}

func terminateChild(p *childProc) {
	if p == nil {
		return
	}
	_ = p.stdin.Close()
	select {
	case <-p.doneCh:
		return
	case <-time.After(gracefulExitWait):
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Signal(syscall.SIGTERM)
	}
	select {
	case <-p.doneCh:
		return
	case <-time.After(sigtermExitWait):
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	select {
	case <-p.doneCh:
	case <-time.After(500 * time.Millisecond):
	}
}

func redactSecret(msg, secret string) string {
	if secret == "" || !strings.Contains(msg, secret) {
		return msg
	}
	return strings.ReplaceAll(msg, secret, "[REDACTED]")
}

func (c *StdioClient) call(ctx context.Context, req bridgeRequest, secret string) (*bridgeResponse, error) {
	req.ID = c.nextID.Add(1)

	timeout := defaultCallTimeout
	switch req.Op {
	case "unlock":
		timeout = unlockCallTimeout
	case "text":
		timeout = textChunkTimeout
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	c.ioMu.Lock()
	defer c.ioMu.Unlock()

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	proc, sc, err := c.ensureStartedLocked()
	if err != nil {
		return nil, errors.New(redactSecret(err.Error(), secret))
	}

	raw, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("marshal %s request failed", req.Op)
	}
	raw = append(raw, '\n')
	_, writeErr := proc.stdin.Write(raw)
	// Immediately scrub serialized request bytes (critical for unlock password).
	clear(raw)
	if writeErr != nil {
		c.dropProc(proc)
		return nil, fmt.Errorf("write %s request failed", req.Op)
	}

	type scanResult struct {
		line []byte
		ok   bool
		err  error
	}
	resCh := make(chan scanResult, 1)
	go func() {
		if sc.Scan() {
			line := append([]byte(nil), sc.Bytes()...)
			resCh <- scanResult{line: line, ok: true}
			return
		}
		resCh <- scanResult{ok: false, err: sc.Err()}
	}()

	var sr scanResult
	select {
	case <-ctx.Done():
		// Terminate unresponsive helper so scanner goroutine unblocks immediately.
		c.dropProc(proc)
		<-resCh
		return nil, ctx.Err()
	case sr = <-resCh:
	}

	if !sr.ok {
		c.dropProc(proc)
		if sr.err != nil {
			return nil, fmt.Errorf("read %s response failed: %s", req.Op, redactSecret(sr.err.Error(), secret))
		}
		return nil, fmt.Errorf("vela-screen-control exited during %s", req.Op)
	}

	var resp bridgeResponse
	if err := json.Unmarshal(sr.line, &resp); err != nil {
		return nil, fmt.Errorf("decode %s response failed", req.Op)
	}
	if resp.ID != 0 && resp.ID != req.ID {
		c.dropProc(proc)
		return nil, fmt.Errorf("mismatched response id for %s", req.Op)
	}
	if !resp.OK {
		errMsg := redactSecret(resp.Error, secret)
		if errMsg == "" {
			errMsg = "helper_error"
		}
		return nil, errors.New(errMsg)
	}
	return &resp, nil
}

func (c *StdioClient) Pointer(ctx context.Context, req PointerRequest) error {
	x, y := req.X, req.Y
	_, err := c.call(ctx, bridgeRequest{
		Op:        "pointer",
		Action:    req.Action,
		X:         &x,
		Y:         &y,
		DisplayID: req.DisplayID,
		WindowID:  req.WindowID,
		Fresh:     req.Fresh,
	}, "")
	return err
}

func (c *StdioClient) Scroll(ctx context.Context, req ScrollRequest) error {
	dx, dy := req.DX, req.DY
	_, err := c.call(ctx, bridgeRequest{
		Op:        "scroll",
		DX:        &dx,
		DY:        &dy,
		X:         req.X,
		Y:         req.Y,
		DisplayID: req.DisplayID,
		WindowID:  req.WindowID,
	}, "")
	return err
}

func (c *StdioClient) ScrollTo(ctx context.Context, req ScrollToRequest) error {
	v := req.Value
	_, err := c.call(ctx, bridgeRequest{
		Op:        "scroll_to",
		Value:     &v,
		Axis:      req.Axis,
		X:         req.X,
		Y:         req.Y,
		DisplayID: req.DisplayID,
		WindowID:  req.WindowID,
	}, "")
	return err
}

func (c *StdioClient) Key(ctx context.Context, req KeyRequest) error {
	_, err := c.call(ctx, bridgeRequest{
		Op:        "key",
		Key:       req.Key,
		Action:    req.Action,
		Modifiers: req.Modifiers,
	}, "")
	return err
}

func splitUTF8ByRunes(s string, maxRunes int) []string {
	if s == "" || maxRunes <= 0 {
		return nil
	}
	var chunks []string
	start := 0
	count := 0
	for idx := range s {
		if count == maxRunes {
			chunks = append(chunks, s[start:idx])
			start = idx
			count = 0
		}
		count++
	}
	if start < len(s) {
		chunks = append(chunks, s[start:])
	}
	return chunks
}

func (c *StdioClient) Text(ctx context.Context, req TextRequest) error {
	if req.Text == "" {
		return nil
	}
	for _, chunk := range splitUTF8ByRunes(req.Text, textChunkMaxRunes) {
		txt := chunk
		if _, err := c.call(ctx, bridgeRequest{
			Op:       "text",
			Text:     &txt,
			WindowID: req.WindowID,
		}, ""); err != nil {
			return err
		}
	}
	return nil
}

func (c *StdioClient) WindowsList(ctx context.Context) ([]ipc.WindowSummary, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "windows_list"}, "")
	if err != nil {
		return nil, err
	}
	if resp.Data == nil || resp.Data.Windows == nil {
		return []ipc.WindowSummary{}, nil
	}
	return resp.Data.Windows, nil
}

func (c *StdioClient) FocusWindow(ctx context.Context, windowID uint32) (*ipc.WindowSummary, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "focus_window", WindowID: windowID}, "")
	if err != nil {
		return nil, err
	}
	if resp.Data == nil {
		return nil, nil
	}
	return resp.Data.Window, nil
}

func (c *StdioClient) CloseWindow(ctx context.Context, windowID uint32) error {
	_, err := c.call(ctx, bridgeRequest{Op: "close_window", WindowID: windowID}, "")
	return err
}

func (c *StdioClient) FocusPrevious(ctx context.Context) (*ipc.WindowSummary, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "focus_previous"}, "")
	if err != nil {
		return nil, err
	}
	if resp.Data == nil {
		return nil, nil
	}
	return resp.Data.Window, nil
}

func (c *StdioClient) ClipboardGet(ctx context.Context) (ClipboardSnapshot, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "clipboard_get"}, "")
	if err != nil {
		return ClipboardSnapshot{}, err
	}
	if resp.Data == nil {
		return ClipboardSnapshot{}, nil
	}
	snap := ClipboardSnapshot{
		ChangeCount: resp.Data.ChangeCount,
		Transient:   resp.Data.Transient,
	}
	if !snap.Transient && resp.Data.Text != nil {
		snap.Text = *resp.Data.Text
		snap.HasText = true
	}
	return snap, nil
}

func (c *StdioClient) ClipboardSet(ctx context.Context, text string) (int, error) {
	txt := text
	resp, err := c.call(ctx, bridgeRequest{Op: "clipboard_set", Text: &txt}, "")
	if err != nil {
		return 0, err
	}
	if resp.Data == nil {
		return 0, nil
	}
	return resp.Data.ChangeCount, nil
}

func (c *StdioClient) LockStatus(ctx context.Context) (bool, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "lock_status"}, "")
	if err != nil {
		return false, err
	}
	if resp.Data == nil {
		return false, nil
	}
	return resp.Data.Locked, nil
}

func (c *StdioClient) LockCapture(ctx context.Context, displayID uint32, maxWidth int, quality float64) (LockFrame, error) {
	resp, err := c.call(ctx, bridgeRequest{
		Op:        "lock_capture",
		DisplayID: displayID,
		MaxWidth:  maxWidth,
		Quality:   quality,
	}, "")
	if err != nil {
		return LockFrame{}, err
	}
	if resp.Data == nil || resp.Data.JPEGBase64 == "" || resp.Data.Width <= 0 || resp.Data.Height <= 0 {
		return LockFrame{}, errors.New("empty lock capture response")
	}
	jpegBytes, err := base64.StdEncoding.DecodeString(resp.Data.JPEGBase64)
	if err != nil {
		return LockFrame{}, fmt.Errorf("decode lock jpeg: %w", err)
	}
	return LockFrame{
		Width:  uint16(resp.Data.Width),
		Height: uint16(resp.Data.Height),
		JPEG:   jpegBytes,
	}, nil
}

func (c *StdioClient) LockNow(ctx context.Context) error {
	_, err := c.call(ctx, bridgeRequest{Op: "lock_now"}, "")
	return err
}

func (c *StdioClient) Unlock(ctx context.Context, password string) (UnlockResult, error) {
	resp, err := c.call(ctx, bridgeRequest{Op: "unlock", Password: password}, password)
	if err != nil {
		return UnlockResult{Status: "error", Message: "unlock_failed"}, errors.New(redactSecret(err.Error(), password))
	}
	if resp.Data == nil || resp.Data.Status == "" {
		return UnlockResult{Status: "error", Message: "empty_unlock_result"}, nil
	}
	return UnlockResult{
		Status:  resp.Data.Status,
		Message: redactSecret(resp.Data.Message, password),
	}, nil
}

// Close gracefully terminates the helper child process (stdin EOF -> SIGTERM -> SIGKILL).
func (c *StdioClient) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	p := c.proc
	c.proc = nil
	c.scanner = nil
	c.mu.Unlock()

	if p != nil {
		terminateChild(p)
	}
	return nil
}
