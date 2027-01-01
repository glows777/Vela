package permissions

// State matches ScreenPermissionState in screen-protocol-types.ts.
type State string

const (
	StateGranted State = "granted"
	StateDenied  State = "denied"
	StateUnknown State = "unknown"
)

// Status matches ScreenPermissionsStatus in screen-protocol-types.ts.
type Status struct {
	ScreenRecording State `json:"screenRecording"`
	Accessibility   State `json:"accessibility"`
}

func boolToState(ok bool) State {
	if ok {
		return StateGranted
	}
	return StateDenied
}
