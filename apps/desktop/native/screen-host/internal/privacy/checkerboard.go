package privacy

import (
	"slices"
	"time"
)

const (
	// HelperArg invokes the independent privacy curtain AppKit subprocess.
	HelperArg = "--privacy-curtain-helper"

	// PanelTitle names privacy curtain panels so capture filters can identify them.
	PanelTitle = "Vela Privacy Screen"

	// SyntheticEventSentinel matches Swift `VELA_SYNTHETIC_EVENT_SENTINEL`
	// (`kCGEventSourceUserData = 0x56454C415343524E`). Any remote-injected Esc
	// carrying this sentinel MUST be ignored by the local physical Esc escape.
	SyntheticEventSentinel int64 = 0x56454C415343524E

	// EscKeyCode is macOS virtual keycode for the physical Escape key.
	EscKeyCode int64 = 53

	DefaultTTL     = 8 * time.Second
	DefaultEscHold = 1500 * time.Millisecond

	// 4x4 checkerboard of 4pt cells = 16pt x 16pt near-black probe inset 32pt
	// from the bottom-right corner of the primary physical display.
	ProbeCells = 4
	ProbeCell  = 4
	ProbeSide  = ProbeCells * ProbeCell // 16pt
	ProbeInset = 32
	ProbeSlack = 6
)

// Near-black checkerboard probe colors (R, G, B in sRGB).
// Both colors have >= 16 chroma separation from neutral gray so neither pure black
// nor any solid gray background can ever produce a false positive match.
var (
	ProbeColorA = [3]byte{16, 0, 16}
	ProbeColorB = [3]byte{0, 16, 0}
)

// ProbeColorAt returns the expected sRGB (R, G, B) color for cell (cx, cy) from top-left.
func ProbeColorAt(cx, cy int) [3]byte {
	if (cx+cy)%2 == 0 {
		return ProbeColorA
	}
	return ProbeColorB
}

// CheckerboardEval summarizes a 4x4 checkerboard probe evaluation on a 16x16 sRGB BGRA patch.
type CheckerboardEval struct {
	MatchedCells int        `json:"matchedCells"`
	TotalCells   int        `json:"totalCells"`
	Detected     bool       `json:"detected"`
	MeanRGB      [3]float64 `json:"meanRGB"`
}

// EvaluateCheckerboard inspects a side x side tight sRGB BGRA patch (row stride = w*4)
// and counts how many of the 16 checkerboard cells match their expected near-black color
// using the interior 2x2 pixels of each 4x4 cell.
func EvaluateCheckerboard(bgra []byte, w, h int) CheckerboardEval {
	eval := CheckerboardEval{TotalCells: ProbeCells * ProbeCells}
	if w < ProbeSide || h < ProbeSide || len(bgra) < w*h*4 {
		return eval
	}

	var sumR, sumG, sumB float64
	for y := 0; y < ProbeSide; y++ {
		for x := 0; x < ProbeSide; x++ {
			i := (y*w + x) * 4
			sumR += float64(bgra[i+2])
			sumG += float64(bgra[i+1])
			sumB += float64(bgra[i])
		}
	}
	totalPx := float64(ProbeSide * ProbeSide)
	eval.MeanRGB = [3]float64{sumR / totalPx, sumG / totalPx, sumB / totalPx}

	absInt := func(v int) int {
		if v < 0 {
			return -v
		}
		return v
	}

	for cy := 0; cy < ProbeCells; cy++ {
		for cx := 0; cx < ProbeCells; cx++ {
			want := ProbeColorAt(cx, cy)
			var r, g, b int
			for dy := 1; dy <= 2; dy++ {
				for dx := 1; dx <= 2; dx++ {
					i := ((cy*ProbeCell+dy)*w + (cx*ProbeCell + dx)) * 4
					r += int(bgra[i+2])
					g += int(bgra[i+1])
					b += int(bgra[i])
				}
			}
			r /= 4
			g /= 4
			b /= 4

			// Match expected RGB within slack AND verify chroma sign so neutral
			// grays or pure black (0,0,0) always score 0/16.
			if absInt(r-int(want[0])) > ProbeSlack ||
				absInt(g-int(want[1])) > ProbeSlack ||
				absInt(b-int(want[2])) > ProbeSlack {
				continue
			}
			if (cx+cy)%2 == 0 {
				if r-g < 8 || b-g < 8 {
					continue
				}
			} else {
				if g-r < 8 || g-b < 8 {
					continue
				}
			}
			eval.MatchedCells++
		}
	}
	eval.Detected = eval.MatchedCells == eval.TotalCells
	return eval
}

// RenderSyntheticCheckerboardBGRA renders a tight 16x16 sRGB BGRA checkerboard
// matching ProbeColorA / ProbeColorB (used by unit tests).
func RenderSyntheticCheckerboardBGRA() []byte {
	buf := make([]byte, ProbeSide*ProbeSide*4)
	for cy := 0; cy < ProbeCells; cy++ {
		for cx := 0; cx < ProbeCells; cx++ {
			col := ProbeColorAt(cx, cy)
			for dy := 0; dy < ProbeCell; dy++ {
				for dx := 0; dx < ProbeCell; dx++ {
					i := ((cy*ProbeCell+dy)*ProbeSide + (cx*ProbeCell + dx)) * 4
					buf[i] = col[2]   // B
					buf[i+1] = col[1] // G
					buf[i+2] = col[0] // R
					buf[i+3] = 255    // A
				}
			}
		}
	}
	return buf
}

// ScreenLayoutEntry captures the identity and geometry of one physical display
// covered by the privacy curtain.
type ScreenLayoutEntry struct {
	DisplayID uint32
	X, Y      float64
	W, H      float64
}

// SameScreenLayout reports whether two physical screen layouts cover the exact
// same set of displays with identical bounds (order-independent).
func SameScreenLayout(a, b []ScreenLayoutEntry) bool {
	if len(a) != len(b) {
		return false
	}
	sa := append([]ScreenLayoutEntry(nil), a...)
	sb := append([]ScreenLayoutEntry(nil), b...)
	cmp := func(x, y ScreenLayoutEntry) int {
		if x.DisplayID < y.DisplayID {
			return -1
		}
		if x.DisplayID > y.DisplayID {
			return 1
		}
		return 0
	}
	slices.SortFunc(sa, cmp)
	slices.SortFunc(sb, cmp)
	return slices.Equal(sa, sb)
}
