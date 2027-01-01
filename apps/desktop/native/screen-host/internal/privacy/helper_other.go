//go:build !darwin

package privacy

import (
	"encoding/json"
	"io"
)

// Available reports whether privacy curtain is supported on this platform.
func Available() bool { return false }

// IsScreenLocked always returns false on non-macOS platforms.
func IsScreenLocked() bool { return false }

// RunHelperMain emits an unsupported error and exits non-zero on non-macOS platforms.
func RunHelperMain(_ []string, _ io.Reader, out io.Writer) int {
	_ = json.NewEncoder(out).Encode(HelperEvent{
		Event:  "error",
		Reason: "unsupported_platform",
	})
	return 1
}
