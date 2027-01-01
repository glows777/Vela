package control

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

const (
	// EnvControlBin overrides the path to the native macOS `vela-screen-control` helper.
	EnvControlBin = "VELA_SCREEN_CONTROL_BIN"
)

// PointerRequest represents a normalized (0..1) human pointer action.
type PointerRequest struct {
	Action    string  `json:"action"`
	X         float64 `json:"x"`
	Y         float64 `json:"y"`
	DisplayID uint32  `json:"displayId,omitempty"`
	WindowID  uint32  `json:"windowId,omitempty"`
	Fresh     bool    `json:"fresh,omitempty"`
}

// ScrollRequest represents a pixel-continuous scroll wheel gesture.
type ScrollRequest struct {
	DX        float64  `json:"dx"`
	DY        float64  `json:"dy"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
	DisplayID uint32   `json:"displayId,omitempty"`
	WindowID  uint32   `json:"windowId,omitempty"`
}

// ScrollToRequest represents an Accessibility scrollbar position jump (0..1).
type ScrollToRequest struct {
	Value     float64  `json:"value"`
	Axis      string   `json:"axis,omitempty"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
	DisplayID uint32   `json:"displayId,omitempty"`
	WindowID  uint32   `json:"windowId,omitempty"`
}

// KeyRequest represents a keyboard press/down/up with explicit modifiers.
type KeyRequest struct {
	Key       string   `json:"key"`
	Action    string   `json:"action,omitempty"`
	Modifiers []string `json:"modifiers,omitempty"`
}

// TextRequest represents human text input (layout, IME bypass, or secure typing).
type TextRequest struct {
	Text     string `json:"text"`
	WindowID uint32 `json:"windowId,omitempty"`
}

// ClipboardSnapshot mirrors the macOS general pasteboard snapshot with transient filtering.
type ClipboardSnapshot struct {
	ChangeCount int    `json:"changeCount"`
	Transient   bool   `json:"transient"`
	Text        string `json:"text"`
	HasText     bool   `json:"-"`
}

// LockFrame carries a single JPEG frame captured while the Mac session is locked.
type LockFrame struct {
	Width  uint16
	Height uint16
	JPEG   []byte
}

// UnlockResult mirrors ScreenUnlockStatus (`unlocked | not_locked | still_locked | error`).
type UnlockResult struct {
	Status  string `json:"status"`
	Message string `json:"message,omitempty"`
}

// Controller abstracts the native macOS `vela-screen-control` helper for Host & unit tests.
type Controller interface {
	Pointer(ctx context.Context, req PointerRequest) error
	Scroll(ctx context.Context, req ScrollRequest) error
	ScrollTo(ctx context.Context, req ScrollToRequest) error
	Key(ctx context.Context, req KeyRequest) error
	Text(ctx context.Context, req TextRequest) error
	WindowsList(ctx context.Context) ([]ipc.WindowSummary, error)
	FocusWindow(ctx context.Context, windowID uint32) (*ipc.WindowSummary, error)
	CloseWindow(ctx context.Context, windowID uint32) error
	MoveWindow(ctx context.Context, pid int32, windowID uint32, bounds ipc.Rect) error
	FocusPrevious(ctx context.Context) (*ipc.WindowSummary, error)
	ClipboardGet(ctx context.Context) (ClipboardSnapshot, error)
	ClipboardSet(ctx context.Context, text string) (int, error)
	LockStatus(ctx context.Context) (bool, error)
	LockCapture(ctx context.Context, displayID uint32, maxWidth int, quality float64) (LockFrame, error)
	LockNow(ctx context.Context) error
	Unlock(ctx context.Context, password string) (UnlockResult, error)
	Close() error
}

func isExecutableFile(path string) bool {
	if path == "" {
		return false
	}
	st, err := os.Stat(path)
	if err != nil || st.IsDir() {
		return false
	}
	return st.Mode().Perm()&0o111 != 0
}

// ResolveBinaryPath locates `vela-screen-control` in strict priority order:
// 1. `VELA_SCREEN_CONTROL_BIN` environment override
// 2. Sibling binary alongside the running `vela-screen-host` executable
// 3. Development build path (`apps/desktop/native/screen-control/bin/vela-screen-control`)
func ResolveBinaryPath() string {
	exe, _ := os.Executable()
	cwd, _ := os.Getwd()
	return resolveBinaryPathWith(os.Getenv, exe, cwd)
}

func resolveBinaryPathWith(getenv func(string) string, exePath, cwd string) string {
	if override := strings.TrimSpace(getenv(EnvControlBin)); override != "" {
		if isExecutableFile(override) {
			return override
		}
		return ""
	}

	if exePath != "" {
		exeDir := filepath.Dir(exePath)
		sibling := filepath.Join(exeDir, "vela-screen-control")
		if isExecutableFile(sibling) {
			return sibling
		}
		// Dev layout: apps/desktop/native/screen-host/bin/vela-screen-host
		devFromExe := filepath.Clean(filepath.Join(exeDir, "..", "..", "screen-control", "bin", "vela-screen-control"))
		if isExecutableFile(devFromExe) {
			return devFromExe
		}
	}

	if cwd != "" {
		candidates := []string{
			filepath.Join(cwd, "apps", "desktop", "native", "screen-control", "bin", "vela-screen-control"),
			filepath.Join(cwd, "native", "screen-control", "bin", "vela-screen-control"),
			filepath.Clean(filepath.Join(cwd, "..", "screen-control", "bin", "vela-screen-control")),
		}
		for _, c := range candidates {
			if isExecutableFile(c) {
				return c
			}
		}
	}
	return ""
}
