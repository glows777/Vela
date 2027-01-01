package encoder

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

// CodecMode identifies the VideoToolbox encoder configuration.
type CodecMode string

const (
	CodecH264High     CodecMode = "h264_high"
	CodecH264ConHigh  CodecMode = "h264_conhigh"
	CodecH264Main     CodecMode = "h264_main"
	CodecH264Baseline CodecMode = "h264_baseline"
	CodecHEVC420      CodecMode = "h265"
	CodecHEVC444      CodecMode = "h265_444"
)

const (
	Pix420v uint32 = 0x34323076 // '420v'
	Pix444v uint32 = 0x34343476 // '444v'
	PixBGRA uint32 = 0x42475241 // 'BGRA'
)

// EncOutput is one encoded Annex-B access unit emitted by the hardware encoder.
type EncOutput struct {
	AnnexB []byte
	Key    bool
	VPS    []byte
	SPS    []byte
	PPS    []byte
}

// Config configures a video encoder instance.
type Config struct {
	Width   int
	Height  int
	Mode    CodecMode
	Bitrate int
	FPS     int
	OnOut   func(EncOutput)
}

// ErrEncoderClosed is returned when encoding is attempted on a closed encoder
// (for example, during concurrent viewer teardown or codec renegotiation).
var ErrEncoderClosed = errors.New("encoder closed")

// VideoEncoder abstracts VideoToolbox hardware encoding for unit testability.
type VideoEncoder interface {
	EncodePixelBuffer(pb uintptr, ts time.Duration, forceKey bool) error
	SetBitrate(bps int)
	SetFrameRate(fps int)
	Flush()
	Close()
}

// IsHEVC reports whether mode encodes HEVC/H.265.
func (m CodecMode) IsHEVC() bool {
	return m == CodecHEVC420 || m == CodecHEVC444
}

// EnableLowLatencyRateControl reports whether VideoToolbox's low-latency rate
// control should be enabled. Per Slice 0 empirical verification on Apple Silicon
// macOS 26.5, enabling it silently forces HEVC 4:4:4 down to 4:2:0, so it MUST
// be disabled for CodecHEVC444.
func (m CodecMode) EnableLowLatencyRateControl() bool {
	return m != CodecHEVC444
}

// ModeFromNegotiated maps a negotiated WebRTC MIME/FMTP and out-of-band hevc444
// flag to a concrete CodecMode.
func ModeFromNegotiated(mimeType, fmtp string, hevc444 bool) CodecMode {
	if strings.EqualFold(mimeType, "video/H265") {
		if hevc444 {
			return CodecHEVC444
		}
		return CodecHEVC420
	}
	lower := strings.ToLower(fmtp)
	if idx := strings.Index(lower, "profile-level-id="); idx >= 0 && len(lower) >= idx+23 {
		plid := lower[idx+17 : idx+23]
		switch {
		case strings.HasPrefix(plid, "640c"):
			return CodecH264ConHigh
		case strings.HasPrefix(plid, "64"):
			return CodecH264High
		case strings.HasPrefix(plid, "4d"):
			return CodecH264Main
		case strings.HasPrefix(plid, "42"):
			return CodecH264Baseline
		}
	}
	return CodecH264High
}

// HEVCSPSInfo holds parsed HEVC Sequence Parameter Set fields for chroma verification.
type HEVCSPSInfo struct {
	ProfileIDC      int    `json:"generalProfileIdc"`
	ChromaFormatIDC int    `json:"chromaFormatIdc"`
	ChromaName      string `json:"chromaName"`
	LevelIDC        int    `json:"generalLevelIdc"`
}

// AVCCToAnnexB converts 4-byte length-prefixed AVCC/HVCC NALUs to Annex-B start codes.
func AVCCToAnnexB(avcc []byte) []byte {
	out := make([]byte, 0, len(avcc)+16)
	for len(avcc) >= 4 {
		n := int(avcc[0])<<24 | int(avcc[1])<<16 | int(avcc[2])<<8 | int(avcc[3])
		avcc = avcc[4:]
		if n <= 0 || n > len(avcc) {
			break
		}
		out = append(out, 0, 0, 0, 1)
		out = append(out, avcc[:n]...)
		avcc = avcc[n:]
	}
	return out
}

func iterNALs(au []byte, fn func([]byte)) {
	start := -1
	for i := 0; i+2 < len(au); {
		if au[i] == 0 && au[i+1] == 0 && au[i+2] == 1 {
			if start >= 0 {
				end := i
				for end > start && au[end-1] == 0 {
					end--
				}
				if end > start {
					fn(au[start:end])
				}
			}
			i += 3
			start = i
			continue
		}
		i++
	}
	if start >= 0 && start < len(au) {
		fn(au[start:])
	}
}

// IsH264IDR reports whether an Annex-B H.264 access unit contains an IDR NAL (type 5).
func IsH264IDR(au []byte) bool {
	ok := false
	iterNALs(au, func(n []byte) {
		if len(n) > 0 && n[0]&0x1f == 5 {
			ok = true
		}
	})
	return ok
}

// HasH264SPS reports whether an Annex-B H.264 access unit contains an SPS NAL (type 7).
func HasH264SPS(au []byte) bool {
	ok := false
	iterNALs(au, func(n []byte) {
		if len(n) > 0 && n[0]&0x1f == 7 {
			ok = true
		}
	})
	return ok
}

// IsHEVCIRAP reports whether an Annex-B HEVC access unit contains an IRAP NAL (types 16..21).
func IsHEVCIRAP(au []byte) bool {
	ok := false
	iterNALs(au, func(n []byte) {
		if len(n) >= 2 {
			t := (n[0] >> 1) & 0x3f
			if t >= 16 && t <= 21 {
				ok = true
			}
		}
	})
	return ok
}

// HasHEVCSPS reports whether an Annex-B HEVC access unit contains an SPS NAL (type 33).
func HasHEVCSPS(au []byte) bool {
	ok := false
	iterNALs(au, func(n []byte) {
		if len(n) >= 2 && ((n[0]>>1)&0x3f) == 33 {
			ok = true
		}
	})
	return ok
}

func stripEPB(nal []byte) []byte {
	rbsp := make([]byte, 0, len(nal))
	zeros := 0
	for _, b := range nal {
		if zeros == 2 && b == 3 {
			zeros = 0
			continue
		}
		rbsp = append(rbsp, b)
		if b == 0 {
			zeros++
		} else {
			zeros = 0
		}
	}
	return rbsp
}

type bitReader struct {
	data []byte
	pos  int
}

func (b *bitReader) readBits(n int) (uint32, bool) {
	if b.pos+n > len(b.data)*8 {
		return 0, false
	}
	var v uint32
	for i := 0; i < n; i++ {
		byteIdx := b.pos >> 3
		bitIdx := 7 - (b.pos & 7)
		v = (v << 1) | uint32((b.data[byteIdx]>>bitIdx)&1)
		b.pos++
	}
	return v, true
}

func (b *bitReader) readUE() (uint32, bool) {
	zeros := 0
	for {
		bit, ok := b.readBits(1)
		if !ok {
			return 0, false
		}
		if bit == 1 {
			break
		}
		zeros++
		if zeros > 31 {
			return 0, false
		}
	}
	if zeros == 0 {
		return 0, true
	}
	rem, ok := b.readBits(zeros)
	if !ok {
		return 0, false
	}
	return ((1 << zeros) - 1) + rem, true
}

// ParseHEVCSPS parses general_profile_idc, general_level_idc, and chroma_format_idc
// from an HEVC SPS NAL unit (without Annex-B start code).
func ParseHEVCSPS(sps []byte) (HEVCSPSInfo, error) {
	if len(sps) < 16 {
		return HEVCSPSInfo{}, errors.New("SPS too short")
	}
	rbsp := stripEPB(sps[2:])
	br := &bitReader{data: rbsp}
	if _, ok := br.readBits(4); !ok {
		return HEVCSPSInfo{}, errors.New("truncated vps_id")
	}
	maxSubMinus1, ok := br.readBits(3)
	if !ok {
		return HEVCSPSInfo{}, errors.New("truncated max_sub_layers")
	}
	if _, ok := br.readBits(1); !ok {
		return HEVCSPSInfo{}, errors.New("truncated nesting")
	}
	_, _ = br.readBits(2)
	_, _ = br.readBits(1)
	profIDC, ok := br.readBits(5)
	if !ok {
		return HEVCSPSInfo{}, errors.New("truncated profile_idc")
	}
	for i := 0; i < 10; i++ {
		if _, ok := br.readBits(8); !ok {
			return HEVCSPSInfo{}, errors.New("truncated ptl flags")
		}
	}
	levelIDC, ok := br.readBits(8)
	if !ok {
		return HEVCSPSInfo{}, errors.New("truncated level_idc")
	}
	subProf := make([]uint32, maxSubMinus1)
	subLvl := make([]uint32, maxSubMinus1)
	for i := uint32(0); i < maxSubMinus1; i++ {
		subProf[i], _ = br.readBits(1)
		subLvl[i], _ = br.readBits(1)
	}
	if maxSubMinus1 > 0 {
		for i := maxSubMinus1; i < 8; i++ {
			_, _ = br.readBits(2)
		}
	}
	for i := uint32(0); i < maxSubMinus1; i++ {
		if subProf[i] != 0 {
			for j := 0; j < 11; j++ {
				_, _ = br.readBits(8)
			}
		}
		if subLvl[i] != 0 {
			_, _ = br.readBits(8)
		}
	}
	if _, ok := br.readUE(); !ok {
		return HEVCSPSInfo{}, errors.New("truncated sps_id")
	}
	chroma, ok := br.readUE()
	if !ok {
		return HEVCSPSInfo{}, errors.New("truncated chroma_format_idc")
	}
	names := map[uint32]string{0: "monochrome", 1: "4:2:0", 2: "4:2:2", 3: "4:4:4"}
	name := names[chroma]
	if name == "" {
		name = fmt.Sprintf("unknown(%d)", chroma)
	}
	return HEVCSPSInfo{
		ProfileIDC:      int(profIDC),
		ChromaFormatIDC: int(chroma),
		ChromaName:      name,
		LevelIDC:        int(levelIDC),
	}, nil
}
