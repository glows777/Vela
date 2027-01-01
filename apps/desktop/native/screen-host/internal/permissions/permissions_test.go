package permissions

import (
	"encoding/json"
	"runtime"
	"testing"
)

func TestProbeReturnsValidJSONStates(t *testing.T) {
	st, err := Probe()
	if err != nil {
		t.Fatalf("Probe() returned error: %v", err)
	}
	valid := map[State]bool{StateGranted: true, StateDenied: true, StateUnknown: true}
	if !valid[st.ScreenRecording] || !valid[st.Accessibility] {
		t.Fatalf("unexpected permission states: %+v", st)
	}
	if runtime.GOOS == "darwin" {
		if st.ScreenRecording == StateUnknown || st.Accessibility == StateUnknown {
			t.Fatalf("expected concrete granted/denied on darwin, got %+v", st)
		}
	}

	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	var decoded map[string]string
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if decoded["screenRecording"] == "" || decoded["accessibility"] == "" {
		t.Fatalf("unexpected json payload: %s", string(raw))
	}
}
