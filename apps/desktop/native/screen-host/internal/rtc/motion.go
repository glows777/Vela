package rtc

import (
	"encoding/json"
	"sync"
)

// MaxDataChannelMessageBytes mirrors SCREEN_MAX_CLIENT_JSON_BYTES (128 KiB)
// from apps/desktop/src/shared/screen-protocol.ts for inbound DataChannel payloads.
const MaxDataChannelMessageBytes = 128 * 1024

// ChannelCounters tracks DataChannel event handling metrics.
type ChannelCounters struct {
	MotionAccepted     uint64 `json:"motionAccepted"`
	MotionDroppedStale uint64 `json:"motionDroppedStale"`
	InputAccepted      uint64 `json:"inputAccepted"`
	PingsResponded     uint64 `json:"pingsResponded"`
	InvalidDropped     uint64 `json:"invalidDropped"`
}

// ChannelTracker parses incoming JSON messages on the `motion` (unordered,
// id=100) and `input` (ordered) DataChannels, enforces the 128 KiB message
// limit, filters out-of-order stale `motion` packets by `seq`, echoes `ping`
// probes for RTT verification, and reports accepted payloads for HID dispatch.
type ChannelTracker struct {
	mu           sync.Mutex
	hasMotionSeq bool
	lastMotion   uint32
	counters     ChannelCounters
}

type dcEnvelope struct {
	Type string          `json:"type"`
	Seq  *uint32         `json:"seq,omitempty"`
	ID   json.RawMessage `json:"id,omitempty"`
}

type dcPong struct {
	Type    string          `json:"type"`
	Channel string          `json:"channel"`
	ID      json.RawMessage `json:"id,omitempty"`
}

// HandleMotion processes one message received on the unordered `motion` DataChannel.
// Returns (reply, isPing, acceptedForDispatch).
func (t *ChannelTracker) HandleMotion(raw []byte) ([]byte, bool, bool) {
	if len(raw) == 0 || len(raw) > MaxDataChannelMessageBytes {
		t.mu.Lock()
		t.counters.InvalidDropped++
		t.mu.Unlock()
		return nil, false, false
	}
	var msg dcEnvelope
	if err := json.Unmarshal(raw, &msg); err != nil || msg.Type == "" {
		t.mu.Lock()
		t.counters.InvalidDropped++
		t.mu.Unlock()
		return nil, false, false
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	if msg.Type == "ping" {
		t.counters.PingsResponded++
		reply, _ := json.Marshal(dcPong{Type: "pong", Channel: "motion", ID: msg.ID})
		return reply, true, false
	}

	if msg.Seq != nil {
		seq := *msg.Seq
		if t.hasMotionSeq && int32(seq-t.lastMotion) <= 0 {
			t.counters.MotionDroppedStale++
			return nil, false, false
		}
		t.hasMotionSeq = true
		t.lastMotion = seq
	}
	t.counters.MotionAccepted++
	return nil, false, true
}

// HandleInput processes one message received on the ordered `input` DataChannel.
// Returns (reply, isPing, acceptedForDispatch).
func (t *ChannelTracker) HandleInput(raw []byte) ([]byte, bool, bool) {
	if len(raw) == 0 || len(raw) > MaxDataChannelMessageBytes {
		t.mu.Lock()
		t.counters.InvalidDropped++
		t.mu.Unlock()
		return nil, false, false
	}
	var msg dcEnvelope
	if err := json.Unmarshal(raw, &msg); err != nil || msg.Type == "" {
		t.mu.Lock()
		t.counters.InvalidDropped++
		t.mu.Unlock()
		return nil, false, false
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	if msg.Type == "ping" {
		t.counters.PingsResponded++
		reply, _ := json.Marshal(dcPong{Type: "pong", Channel: "input", ID: msg.ID})
		return reply, true, false
	}

	t.counters.InputAccepted++
	return nil, false, true
}

// Snapshot returns a copy of the current DataChannel counters.
func (t *ChannelTracker) Snapshot() ChannelCounters {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.counters
}
