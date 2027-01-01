package encoder

import (
	"bytes"
	"testing"
)

func TestCodecModeLowLatencyGuard(t *testing.T) {
	if CodecHEVC444.EnableLowLatencyRateControl() {
		t.Fatal("CodecHEVC444 must disable EnableLowLatencyRateControl to avoid 4:4:4 -> 4:2:0 downgrade")
	}
	for _, m := range []CodecMode{CodecH264High, CodecH264ConHigh, CodecH264Main, CodecH264Baseline, CodecHEVC420} {
		if !m.EnableLowLatencyRateControl() {
			t.Fatalf("expected EnableLowLatencyRateControl=true for %s", m)
		}
	}
}

func TestModeFromNegotiated(t *testing.T) {
	cases := []struct {
		mime    string
		fmtp    string
		hevc444 bool
		want    CodecMode
	}{
		{"video/H265", "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST", true, CodecHEVC444},
		{"video/H265", "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST", false, CodecHEVC420},
		{"video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f", false, CodecH264ConHigh},
		{"video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f", false, CodecH264High},
		{"video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f", false, CodecH264Main},
		{"video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", false, CodecH264Baseline},
	}
	for _, tc := range cases {
		if got := ModeFromNegotiated(tc.mime, tc.fmtp, tc.hevc444); got != tc.want {
			t.Fatalf("ModeFromNegotiated(%q, %q, %v) = %s, want %s", tc.mime, tc.fmtp, tc.hevc444, got, tc.want)
		}
	}
}

func TestAVCCToAnnexBAndNALDetection(t *testing.T) {
	// SPS (0x67) + IDR (0x65)
	avcc := []byte{
		0, 0, 0, 2, 0x67, 0x64,
		0, 0, 0, 3, 0x65, 0x88, 0x84,
	}
	annexB := AVCCToAnnexB(avcc)
	want := []byte{0, 0, 0, 1, 0x67, 0x64, 0, 0, 0, 1, 0x65, 0x88, 0x84}
	if !bytes.Equal(annexB, want) {
		t.Fatalf("AVCCToAnnexB mismatch: got %x want %x", annexB, want)
	}
	if !HasH264SPS(annexB) || !IsH264IDR(annexB) {
		t.Fatalf("expected HasH264SPS and IsH264IDR to be true")
	}

	// HEVC SPS (type 33 -> 0x42, 0x01) + IDR_W_RADL (type 19 -> 0x26, 0x01)
	hevcAU := []byte{0, 0, 0, 1, 0x42, 0x01, 0x01, 0, 0, 0, 1, 0x26, 0x01, 0xaf}
	if !HasHEVCSPS(hevcAU) || !IsHEVCIRAP(hevcAU) {
		t.Fatalf("expected HasHEVCSPS and IsHEVCIRAP to be true")
	}
}
