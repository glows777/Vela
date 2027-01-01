package capture

import "testing"

func TestEncodeJPEGHandlesExtremeNarrowAndShortWindows(t *testing.T) {
	cases := []struct {
		name     string
		w, h     int
		maxWidth int
	}{
		{"ultra-wide-2px-tall", 1400, 2, 1280},
		{"ultra-wide-3px-tall", 2560, 3, 1280},
		{"ultra-narrow-tall", 2, 1400, 1280},
		{"odd-narrow-tall", 3, 1401, 1280},
		{"standard-hd", 1920, 1080, 1280},
		{"tiny-2x2", 2, 2, 1280},
	}

	for _, tc := range cases {
		t.Run("bgra/"+tc.name, func(t *testing.T) {
			stride := tc.w*4 + 16
			buf := make([]byte, tc.h*stride)
			for i := range buf {
				buf[i] = byte(i % 251)
			}
			jpg, outW, outH, err := encodeBGRAPlanesToJPEG(tc.w, tc.h, stride, buf, tc.maxWidth, 72)
			if err != nil {
				t.Fatalf("encodeBGRAPlanesToJPEG(%dx%d): %v", tc.w, tc.h, err)
			}
			if len(jpg) < 4 || jpg[0] != 0xff || jpg[1] != 0xd8 {
				t.Fatalf("invalid JPEG SOI for %dx%d", tc.w, tc.h)
			}
			if outW < 2 || outH < 2 || outW > tc.w || outH > tc.h {
				t.Fatalf("unexpected output dims %dx%d for src %dx%d", outW, outH, tc.w, tc.h)
			}
		})

		t.Run("nv12/"+tc.name, func(t *testing.T) {
			yStride := tc.w + 8
			yPlane := make([]byte, tc.h*yStride)
			uvRows := (tc.h + 1) / 2
			uvPairs := (tc.w + 1) / 2
			uvStride := uvPairs*2 + 8
			uvPlane := make([]byte, uvRows*uvStride)
			for i := range yPlane {
				yPlane[i] = 128
			}
			for i := range uvPlane {
				uvPlane[i] = 128
			}
			jpg, outW, outH, err := encodeNV12PlanesToJPEG(tc.w, tc.h, yStride, yPlane, uvStride, uvPlane, tc.maxWidth, 72)
			if err != nil {
				t.Fatalf("encodeNV12PlanesToJPEG(%dx%d): %v", tc.w, tc.h, err)
			}
			if len(jpg) < 4 || jpg[0] != 0xff || jpg[1] != 0xd8 {
				t.Fatalf("invalid JPEG SOI for %dx%d", tc.w, tc.h)
			}
			if outW < 2 || outH < 2 || outW > tc.w || outH > tc.h {
				t.Fatalf("unexpected output dims %dx%d for src %dx%d", outW, outH, tc.w, tc.h)
			}
		})
	}
}
