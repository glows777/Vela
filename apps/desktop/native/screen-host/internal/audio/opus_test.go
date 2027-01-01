package audio

import (
	"math"
	"runtime"
	"testing"
)

func TestOpusEncoderProducesPacketsOnDarwin(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("AudioToolbox Opus encoder is darwin-only")
	}
	enc, err := NewOpusEncoder(DefaultBitrate)
	if err != nil {
		t.Fatalf("NewOpusEncoder: %v", err)
	}
	defer enc.Close()

	// Feed 100 ms (5 x 20 ms) of 440 Hz stereo sine wave.
	totalFrames := FrameSamples * 5
	pcm := make([]float32, totalFrames*Channels)
	for i := 0; i < totalFrames; i++ {
		s := float32(0.25 * math.Sin(2*math.Pi*440*float64(i)/SampleRate))
		pcm[2*i] = s
		pcm[2*i+1] = s
	}
	pkts, err := enc.Encode(pcm)
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	if len(pkts) < 3 {
		t.Fatalf("expected >= 3 Opus packets from 100ms PCM, got %d", len(pkts))
	}
	for i, pkt := range pkts {
		if len(pkt) == 0 {
			t.Fatalf("packet %d is empty", i)
		}
	}
}
