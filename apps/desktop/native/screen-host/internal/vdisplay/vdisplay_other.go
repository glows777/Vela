//go:build !darwin

package vdisplay

import (
	"context"
	"encoding/json"
	"io"
)

// Available reports whether virtual displays are supported on this platform.
func Available() bool { return false }

// DisplayOnline always returns false on non-macOS platforms.
func DisplayOnline(_ uint32) bool { return false }

// ProbeLiveBounds always returns false on non-macOS platforms.
func ProbeLiveBounds(_ context.Context, _ uint32) (Rect, bool) { return Rect{}, false }

// DeclareWake is a no-op on non-macOS platforms.
func DeclareWake() {}

// SnapshotWindows returns nil on non-macOS platforms.
func SnapshotWindows() []WindowBounds { return nil }

// MoveWindows is a no-op on non-macOS platforms.
func MoveWindows(_ map[int32]map[uint32]Rect) {}

// RunProbeMain exits non-zero on non-macOS platforms.
func RunProbeMain(_ io.Writer) int { return 1 }

// RunHelperMain emits an unsupported error JSON line and exits non-zero.
func RunHelperMain(_ []string, _ io.Reader, out io.Writer) int {
	_ = json.NewEncoder(out).Encode(Info{Error: ErrUnsupported.Error()})
	return 1
}
