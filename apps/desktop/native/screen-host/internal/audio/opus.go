package audio

import "errors"

const (
	// SampleRate is the Opus audio track sample rate (48 kHz).
	SampleRate = 48000
	// Channels is the stereo channel count.
	Channels = 2
	// FrameSamples is one 20 ms Opus packet in sample frames per channel.
	FrameSamples = 960
	// DefaultBitrate is the target stereo Opus bitrate (128 kbps).
	DefaultBitrate = 128_000
)

// ErrOpusUnavailable is returned when the host OS lacks a native Opus encoder.
var ErrOpusUnavailable = errors.New("native Opus encoder is unavailable on this platform")

// Encoder encodes interleaved 48 kHz stereo float32 PCM into 20 ms Opus packets.
type Encoder interface {
	Encode(pcm []float32) ([][]byte, error)
	Close()
}

var newPlatformOpus func(bitrate int) (Encoder, error)

// NewOpusEncoder creates a native stereo Opus encoder at the requested bitrate.
func NewOpusEncoder(bitrate int) (Encoder, error) {
	if newPlatformOpus == nil {
		return nil, ErrOpusUnavailable
	}
	if bitrate <= 0 {
		bitrate = DefaultBitrate
	}
	return newPlatformOpus(bitrate)
}
