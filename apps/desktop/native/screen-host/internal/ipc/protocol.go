package ipc

import "encoding/json"

// HelloMessage is the first frame sent by vela-screen-host to authenticate the IPC stream.
type HelloMessage struct {
	Type    string `json:"type"` // "hello"
	Token   string `json:"token"`
	Version string `json:"version"`
	PID     int    `json:"pid"`
}

// HostEnvelope wraps a ScreenHostMessage with optional per-viewer routing.
type HostEnvelope struct {
	Type           string `json:"type"` // "msg"
	TargetViewerID string `json:"targetViewerId,omitempty"`
	Message        any    `json:"message"`
}

// AdapterEnvelope is an inbound control frame sent by NativeScreenHostAdapter.
type AdapterEnvelope struct {
	Type     string          `json:"type"` // "cmd" | "shutdown"
	ViewerID string          `json:"viewerId,omitempty"`
	Message  json.RawMessage `json:"message,omitempty"`
	Meta     *CommandMeta    `json:"meta,omitempty"`
}

// CommandMeta mirrors ScreenHostCommandMeta from host-ipc.ts.
type CommandMeta struct {
	Limits           *VideoLimits      `json:"limits,omitempty"`
	CodecPlan        *CodecNegotiation `json:"codecPlan,omitempty"`
	Channel          string            `json:"channel,omitempty"`
	PrivacyHeartbeat bool              `json:"privacyHeartbeat,omitempty"`
}

// VideoLimits mirrors ScreenVideoLimits from video-limits.ts.
type VideoLimits struct {
	Edge         int  `json:"edge"`
	Width        int  `json:"width"`
	Height       int  `json:"height"`
	FPS          int  `json:"fps"`
	MaxBitrate   int  `json:"maxBitrate"`
	StartBitrate int  `json:"startBitrate"`
	MinBitrate   int  `json:"minBitrate"`
	Hold         bool `json:"hold"`
}

// CodecProfile mirrors ScreenCodecProfile from video-limits.ts.
type CodecProfile struct {
	Codec                       string `json:"codec"`
	MimeType                    string `json:"mimeType"`
	SDPFmtpLine                 string `json:"sdpFmtpLine"`
	PayloadType                 uint8  `json:"payloadType"`
	EnableLowLatencyRateControl bool   `json:"enableLowLatencyRateControl"`
	OutOfBandHevc444            bool   `json:"outOfBandHevc444"`
}

// CodecNegotiation mirrors ScreenCodecNegotiationPlan from video-limits.ts.
type CodecNegotiation struct {
	Selected                 CodecProfile   `json:"selected"`
	Fallbacks                []CodecProfile `json:"fallbacks"`
	Hevc444FallbackTimeoutMs int            `json:"hevc444FallbackTimeoutMs"`
	RegisteredProfiles       []CodecProfile `json:"registeredProfiles"`
}

// Rect mirrors ScreenRect.
type Rect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

// DisplayInfo mirrors ScreenDisplayInfo.
type DisplayInfo struct {
	ID      uint32  `json:"id"`
	Name    string  `json:"name"`
	Width   int     `json:"width"`
	Height  int     `json:"height"`
	Scale   float64 `json:"scale"`
	Primary bool    `json:"primary"`
	Virtual bool    `json:"virtual,omitempty"`
	Bounds  *Rect   `json:"bounds,omitempty"`
}

// WindowSummary mirrors ScreenWindowSummary.
type WindowSummary struct {
	ID        uint32 `json:"id"`
	PID       int32  `json:"pid"`
	App       string `json:"app"`
	BundleID  string `json:"bundleId,omitempty"`
	Title     string `json:"title"`
	Bounds    Rect   `json:"bounds"`
	DisplayID uint32 `json:"displayId"`
	Focused   bool   `json:"focused"`
	Icon      string `json:"icon,omitempty"`
}

// TrimWindowsToFrameBudget ensures a HostEnvelope carrying WindowsMessage fits
// within maxJSONBytes by stripping trailing Icon payloads deterministically
// when many windows are open, preventing IPC frame overflows without poll thrash.
func TrimWindowsToFrameBudget(wins []WindowSummary, maxJSONBytes int) []WindowSummary {
	if len(wins) == 0 || maxJSONBytes <= 0 {
		return wins
	}
	env := HostEnvelope{
		Type:    "msg",
		Message: WindowsMessage{Type: "windows", Windows: wins},
	}
	raw, err := json.Marshal(env)
	if err != nil || len(raw) <= maxJSONBytes {
		return wins
	}
	trimmed := append([]WindowSummary(nil), wins...)
	idx := len(trimmed) - 1
	for len(raw) > maxJSONBytes && idx >= 0 {
		excess := len(raw) - maxJSONBytes
		stripped := 0
		for idx >= 0 && stripped < excess {
			if trimmed[idx].Icon != "" {
				// Clearing an icon removes at least `,"icon":"<value>"` (10 + len bytes).
				stripped += len(trimmed[idx].Icon) + 10
				trimmed[idx].Icon = ""
			}
			idx--
		}
		if stripped == 0 {
			break
		}
		env.Message = WindowsMessage{Type: "windows", Windows: trimmed}
		nextRaw, err := json.Marshal(env)
		if err != nil {
			break
		}
		raw = nextRaw
	}
	return trimmed
}

// PhoneDisplayState mirrors ScreenPhoneDisplayState.
type PhoneDisplayState struct {
	Active    bool    `json:"active"`
	Supported bool    `json:"supported"`
	DisplayID uint32  `json:"displayId,omitempty"`
	Width     int     `json:"width,omitempty"`
	Height    int     `json:"height,omitempty"`
	Scale     float64 `json:"scale,omitempty"`
	Error     string  `json:"error,omitempty"`
}

// PrivacyStatus mirrors ScreenPrivacyStatus.
type PrivacyStatus struct {
	State     string `json:"state"`
	Supported bool   `json:"supported"`
	TTLMs     int    `json:"ttlMs,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// StatusMessage mirrors ScreenHostStatusMessage.
type StatusMessage struct {
	Type          string            `json:"type"` // "status"
	DisplayID     uint32            `json:"displayId"`
	Width         int               `json:"width"`
	Height        int               `json:"height"`
	Scale         float64           `json:"scale"`
	Mode          string            `json:"mode"`
	Locked        bool              `json:"locked"`
	Displays      []DisplayInfo     `json:"displays"`
	Windows       bool              `json:"windows"`
	Window        *WindowSummary    `json:"window,omitempty"`
	PhoneDisplay  PhoneDisplayState `json:"phoneDisplay"`
	PrivacyScreen PrivacyStatus     `json:"privacyScreen"`
	Audio         bool              `json:"audio"`
	Codecs        []string          `json:"codecs"`
	Error         string            `json:"error,omitempty"`
}

// RtcOfferMessage mirrors rtc_offer.
type RtcOfferMessage struct {
	Type            string `json:"type"` // "rtc_offer"
	SDP             string `json:"sdp"`
	Codec           string `json:"codec,omitempty"`
	Hevc444         bool   `json:"hevc444,omitempty"`
	MotionChannelID uint16 `json:"motionChannelId,omitempty"`
}

// RtcIceMessage mirrors rtc_ice (bidirectional).
type RtcIceMessage struct {
	Type          string  `json:"type"` // "rtc_ice"
	Candidate     string  `json:"candidate"`
	SDPMid        *string `json:"sdpMid,omitempty"`
	SDPMLineIndex *uint16 `json:"sdpMLineIndex,omitempty"`
}

// RtcStateMessage mirrors rtc.
type RtcStateMessage struct {
	Type   string `json:"type"` // "rtc"
	State  string `json:"state"`
	Codec  string `json:"codec,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// RtcStatsMessage mirrors ScreenHostRtcStatsMessage.
type RtcStatsMessage struct {
	Type          string   `json:"type"` // "rtc_stats"
	Width         int      `json:"width"`
	Height        int      `json:"height"`
	FPS           float64  `json:"fps"`
	Kbps          float64  `json:"kbps"`
	QP            *float64 `json:"qp,omitempty"`
	RTTMs         *float64 `json:"rttMs,omitempty"`
	Codec         string   `json:"codec"`
	Path          string   `json:"path,omitempty"`
	LimitKbps     *float64 `json:"limitKbps,omitempty"`
	CaptureAgeMs  float64  `json:"captureAgeMs"`
	FramesDecoded *uint32  `json:"framesDecoded,omitempty"`
	PacketsLost   *uint32  `json:"packetsLost,omitempty"`
}

// PulseMessage mirrors pulse.
type PulseMessage struct {
	Type         string  `json:"type"` // "pulse"
	Seq          uint32  `json:"seq"`
	Frames       uint32  `json:"frames"`
	CaptureAgeMs float64 `json:"captureAgeMs"`
	TimestampMs  int64   `json:"timestampMs,omitempty"`
}

// UnlockResultMessage mirrors unlock_result.
type UnlockResultMessage struct {
	Type    string `json:"type"` // "unlock_result"
	Status  string `json:"status"`
	Message string `json:"message,omitempty"`
}

// WindowsMessage mirrors Host -> Viewer windows list broadcast.
type WindowsMessage struct {
	Type    string          `json:"type"` // "windows"
	Windows []WindowSummary `json:"windows"`
}

// ClipboardMessage mirrors bidirectional clipboard text synchronization.
type ClipboardMessage struct {
	Type string `json:"type"` // "clipboard"
	Text string `json:"text"`
}

// ViewerTypeProbe inspects the type discriminant of an incoming viewer message.
type ViewerTypeProbe struct {
	Type string `json:"type"`
}

// PointerCommand mirrors Viewer -> Host pointer input (X/Y required via pointers).
type PointerCommand struct {
	Type    string   `json:"type"`
	Action  string   `json:"action"`
	X       *float64 `json:"x"`
	Y       *float64 `json:"y"`
	Seq     *uint32  `json:"seq,omitempty"`
	Fresh   bool     `json:"fresh,omitempty"`
	Channel string   `json:"channel,omitempty"`
}

// ScrollCommand mirrors Viewer -> Host scroll wheel input (DX/DY required via pointers).
type ScrollCommand struct {
	Type string   `json:"type"`
	DX   *float64 `json:"dx"`
	DY   *float64 `json:"dy"`
	X    *float64 `json:"x,omitempty"`
	Y    *float64 `json:"y,omitempty"`
}

// ScrollToCommand mirrors Viewer -> Host Accessibility scrollbar jump (Value required via pointer).
type ScrollToCommand struct {
	Type  string   `json:"type"`
	Value *float64 `json:"value"`
	Axis  string   `json:"axis,omitempty"`
}

// TextCommand mirrors Viewer -> Host text input (Text required via pointer).
type TextCommand struct {
	Type string  `json:"type"`
	Text *string `json:"text"`
}

// KeyCommand mirrors Viewer -> Host keyboard event.
type KeyCommand struct {
	Type      string   `json:"type"`
	Key       string   `json:"key"`
	Action    string   `json:"action,omitempty"`
	Modifiers []string `json:"modifiers,omitempty"`
}

// ClipboardCommand mirrors Viewer -> Host clipboard write (Text required via pointer).
type ClipboardCommand struct {
	Type string  `json:"type"`
	Text *string `json:"text"`
}

// FocusWindowCommand mirrors focus_window.
type FocusWindowCommand struct {
	Type     string `json:"type"`
	WindowID uint32 `json:"windowId"`
}

// CloseWindowCommand mirrors close_window.
type CloseWindowCommand struct {
	Type     string `json:"type"`
	WindowID uint32 `json:"windowId"`
}

// UnlockCommand mirrors Viewer -> Host unlock (password MUST NEVER be logged).
type UnlockCommand struct {
	Type     string `json:"type"`
	Password string `json:"password"`
}

// ViewSize mirrors ScreenViewSize.
type ViewSize struct {
	W int `json:"w"`
	H int `json:"h"`
}

// QualityPreset mirrors ScreenQualityPreset.
type QualityPreset struct {
	FPS      *int  `json:"fps,omitempty"`
	Kbps     *int  `json:"kbps,omitempty"`
	MaxShort *int  `json:"maxShort,omitempty"`
	Hold     *bool `json:"hold,omitempty"`
}

// RtcStartCommand mirrors Viewer -> Host rtc_start.
type RtcStartCommand struct {
	Type    string         `json:"type"`
	Audio   bool           `json:"audio,omitempty"`
	View    *ViewSize      `json:"view,omitempty"`
	Quality *QualityPreset `json:"quality,omitempty"`
	Codecs  []string       `json:"codecs,omitempty"`
	Hevc444 bool           `json:"hevc444,omitempty"`
}

// RtcAnswerCommand mirrors Viewer -> Host rtc_answer.
type RtcAnswerCommand struct {
	Type string `json:"type"`
	SDP  string `json:"sdp"`
}

// RtcQualityCommand mirrors Viewer -> Host rtc_quality.
type RtcQualityCommand struct {
	Type          string         `json:"type"`
	View          *ViewSize      `json:"view,omitempty"`
	Quality       *QualityPreset `json:"quality,omitempty"`
	Background    *bool          `json:"background,omitempty"`
	FramesDecoded *uint32        `json:"framesDecoded,omitempty"`
}

// SelectDisplayCommand mirrors select_display.
type SelectDisplayCommand struct {
	Type      string `json:"type"`
	DisplayID uint32 `json:"displayId"`
}

// SelectWindowCommand mirrors select_window.
type SelectWindowCommand struct {
	Type     string  `json:"type"`
	WindowID *uint32 `json:"windowId"`
}

// PhoneDisplayCommand mirrors Viewer -> Host phone_display.
type PhoneDisplayCommand struct {
	Type    string  `json:"type"`
	Enabled bool    `json:"enabled"`
	Width   int     `json:"width,omitempty"`
	Height  int     `json:"height,omitempty"`
	Scale   float64 `json:"scale,omitempty"`
}

// PrivacyScreenCommand mirrors Viewer -> Host privacy_screen.
type PrivacyScreenCommand struct {
	Type string `json:"type"`
	On   bool   `json:"on"`
}
