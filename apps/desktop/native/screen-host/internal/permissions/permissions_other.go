//go:build !darwin

package permissions

// Probe reports unknown permissions on non-macOS hosts.
func Probe() (Status, error) {
	return Status{
		ScreenRecording: StateUnknown,
		Accessibility:   StateUnknown,
	}, nil
}
