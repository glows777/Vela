package rtc

import (
	"fmt"
	"strings"

	"github.com/pion/webrtc/v4"
)

const (
	// PlayoutDelayURI is the WebRTC low-latency jitter buffer header extension.
	PlayoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"
	// MotionChannelID is the negotiated DataChannel ID for unordered pointer moves.
	MotionChannelID uint16 = 100
	// EphemeralUDPPortMin / Max align with Tailscale ACL `udp:49152-65535`.
	EphemeralUDPPortMin uint16 = 49152
	EphemeralUDPPortMax uint16 = 65535

	PayloadTypeH265         webrtc.PayloadType = 116
	PayloadTypeH264High     webrtc.PayloadType = 102 // 64001f (Electron 45)
	PayloadTypeH264ConHigh  webrtc.PayloadType = 103 // 640c1f (iOS)
	PayloadTypeH264Main     webrtc.PayloadType = 104 // 4d001f
	PayloadTypeH264Baseline webrtc.PayloadType = 105 // 42e01f
	PayloadTypeOpus         webrtc.PayloadType = 111

	FmtpHEVCProfile1 = "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST"
	FmtpH264High     = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f"
	FmtpH264ConHigh  = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f"
	FmtpH264Main     = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f"
	FmtpH264Baseline = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
	FmtpOpus         = "minptime=10;useinbandfec=1"
)

// VideoCodecSpec describes one registered video codec entry.
type VideoCodecSpec struct {
	CodecID     string
	MimeType    string
	SDPFmtpLine string
	PayloadType webrtc.PayloadType
}

// RegisteredVideoCodecs returns the ordered list of video codecs to register
// on the Pion MediaEngine. Both H.264 High profiles (`640c1f` for iOS and
// `64001f` for Electron 45) are ALWAYS registered alongside Main, Baseline,
// and HEVC `profile-id=1`.
func RegisteredVideoCodecs(preferHEVC, preferConHigh bool) []VideoCodecSpec {
	hevc := VideoCodecSpec{
		CodecID:     "h265",
		MimeType:    webrtc.MimeTypeH265,
		SDPFmtpLine: FmtpHEVCProfile1,
		PayloadType: PayloadTypeH265,
	}
	h264High := VideoCodecSpec{
		CodecID:     "h264_high",
		MimeType:    webrtc.MimeTypeH264,
		SDPFmtpLine: FmtpH264High,
		PayloadType: PayloadTypeH264High,
	}
	h264ConHigh := VideoCodecSpec{
		CodecID:     "h264_conhigh",
		MimeType:    webrtc.MimeTypeH264,
		SDPFmtpLine: FmtpH264ConHigh,
		PayloadType: PayloadTypeH264ConHigh,
	}
	h264Main := VideoCodecSpec{
		CodecID:     "h264_main",
		MimeType:    webrtc.MimeTypeH264,
		SDPFmtpLine: FmtpH264Main,
		PayloadType: PayloadTypeH264Main,
	}
	h264Base := VideoCodecSpec{
		CodecID:     "h264_baseline",
		MimeType:    webrtc.MimeTypeH264,
		SDPFmtpLine: FmtpH264Baseline,
		PayloadType: PayloadTypeH264Baseline,
	}

	var list []VideoCodecSpec
	if preferHEVC {
		list = append(list, hevc)
	}
	if preferConHigh {
		list = append(list, h264ConHigh, h264High)
	} else {
		list = append(list, h264High, h264ConHigh)
	}
	list = append(list, h264Main, h264Base)
	if !preferHEVC {
		list = append(list, hevc)
	}
	return list
}

// RegisterCodecs registers all video codecs (always including 640c1f + 64001f +
// H.265 profile-id=1), optional stereo Opus, and the playout-delay header extension.
func RegisterCodecs(me *webrtc.MediaEngine, preferHEVC, preferConHigh, includeAudio bool) error {
	fb := []webrtc.RTCPFeedback{
		{Type: "goog-remb"},
		{Type: "transport-cc"},
		{Type: "ccm", Parameter: "fir"},
		{Type: "nack"},
		{Type: "nack", Parameter: "pli"},
	}
	for _, spec := range RegisteredVideoCodecs(preferHEVC, preferConHigh) {
		if err := me.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:     spec.MimeType,
				ClockRate:    90000,
				SDPFmtpLine:  spec.SDPFmtpLine,
				RTCPFeedback: fb,
			},
			PayloadType: spec.PayloadType,
		}, webrtc.RTPCodecTypeVideo); err != nil {
			return fmt.Errorf("register video codec %s: %w", spec.CodecID, err)
		}
	}
	if includeAudio {
		if err := me.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:     webrtc.MimeTypeOpus,
				ClockRate:    48000,
				Channels:     2,
				SDPFmtpLine:  FmtpOpus,
				RTCPFeedback: []webrtc.RTCPFeedback{{Type: "transport-cc"}},
			},
			PayloadType: PayloadTypeOpus,
		}, webrtc.RTPCodecTypeAudio); err != nil {
			return fmt.Errorf("register audio codec opus: %w", err)
		}
	}
	if err := me.RegisterHeaderExtension(
		webrtc.RTPHeaderExtensionCapability{URI: PlayoutDelayURI},
		webrtc.RTPCodecTypeVideo,
	); err != nil {
		return fmt.Errorf("register playout-delay extension: %w", err)
	}
	return nil
}

// AnswerAcceptsOpus reports whether the remote SDP answer accepted an active audio m-line with Opus.
func AnswerAcceptsOpus(sdp string) bool {
	inAudio := false
	hasOpus := false
	for _, raw := range strings.Split(sdp, "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "m=") {
			if strings.HasPrefix(line, "m=audio ") {
				parts := strings.Fields(line)
				inAudio = len(parts) >= 2 && parts[1] != "0"
			} else {
				inAudio = false
			}
			continue
		}
		if !inAudio {
			continue
		}
		if line == "a=inactive" {
			return false
		}
		if strings.Contains(strings.ToLower(line), "opus/48000") {
			hasOpus = true
		}
	}
	return hasOpus
}

// MungeOpusAnswer adds stereo and maxaveragebitrate hints to the answer SDP Opus fmtp line.
func MungeOpusAnswer(sdp string) string {
	lines := strings.Split(sdp, "\r\n")
	sep := "\r\n"
	if len(lines) == 1 {
		lines = strings.Split(sdp, "\n")
		sep = "\n"
	}
	opusPT := ""
	for _, l := range lines {
		if strings.HasPrefix(l, "a=rtpmap:") && strings.Contains(strings.ToLower(l), "opus/48000") {
			rest := strings.TrimPrefix(l, "a=rtpmap:")
			if sp := strings.IndexByte(rest, ' '); sp > 0 {
				opusPT = rest[:sp]
				break
			}
		}
	}
	if opusPT == "" {
		return sdp
	}
	prefix := "a=fmtp:" + opusPT + " "
	for i, l := range lines {
		if strings.HasPrefix(l, prefix) {
			if !strings.Contains(l, "stereo=1") {
				lines[i] = l + ";stereo=1;sprop-stereo=1;maxaveragebitrate=128000"
			}
			return strings.Join(lines, sep)
		}
	}
	return sdp
}
