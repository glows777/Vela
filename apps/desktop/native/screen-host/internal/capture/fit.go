package capture

import (
	"context"
	"math"
	"time"
)

const (
	// DefaultMaxCaptureLong and DefaultMaxCaptureShort cap unconstrained native
	// captures (e.g. 5K Studio Display) to 4K while preserving 2x Retina clarity
	// on MacBook and Fit to Phone portrait displays.
	DefaultMaxCaptureLong  = 3840
	DefaultMaxCaptureShort = 2160
)

// FitCaptureSize fits source dimensions (srcW, srcH) proportionally within a
// bounding box (maxW, maxH) with even alignment and zero letterboxing.
//
// If maxW < 2 or maxH < 2, the bounding box defaults to 4K (3840x2160) oriented
// to match the source. If the bounding box has the opposite orientation from
// the source (for example, a stale landscape viewer box carried into portrait
// Fit to Phone or a tall window), the bounding box is rotated to match the
// source orientation so portrait sources are never crushed into a tiny box.
func FitCaptureSize(srcW, srcH float64, maxW, maxH int) (int, int) {
	if srcW < 2 || srcH < 2 || math.IsNaN(srcW) || math.IsNaN(srcH) || math.IsInf(srcW, 0) || math.IsInf(srcH, 0) {
		return 1280, 720
	}
	srcPortrait := srcH > srcW

	if maxW < 2 || maxH < 2 {
		if srcPortrait {
			maxW, maxH = DefaultMaxCaptureShort, DefaultMaxCaptureLong
		} else {
			maxW, maxH = DefaultMaxCaptureLong, DefaultMaxCaptureShort
		}
	} else if srcW != srcH && maxW != maxH && (srcW > srcH) != (maxW > maxH) {
		maxW, maxH = maxH, maxW
	}

	sc := min(1.0, float64(maxW)/srcW, float64(maxH)/srcH)
	w := max(2, int(srcW*sc)&^1)
	h := max(2, int(srcH*sc)&^1)
	if capW := maxW &^ 1; capW >= 2 && w > capW {
		w = capW
	}
	if capH := maxH &^ 1; capH >= 2 && h > capH {
		h = capH
	}
	return w, h
}

// RetryUntilFound runs check up to maxAttempts times (sleeping delay between
// retries using sleepFn) until found == true or an unrecoverable error occurs.
func RetryUntilFound[T any](
	maxAttempts int,
	delay time.Duration,
	sleepFn func(time.Duration),
	check func(attempt int) (val T, found bool, err error),
) (T, bool, error) {
	var zero T
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	if sleepFn == nil {
		sleepFn = time.Sleep
	}
	for attempt := 0; attempt < maxAttempts; attempt++ {
		val, found, err := check(attempt)
		if err != nil {
			return zero, false, err
		}
		if found {
			return val, true, nil
		}
		if attempt+1 < maxAttempts && delay > 0 {
			sleepFn(delay)
		}
	}
	return zero, false, nil
}

// RetryUntilFoundCtx runs check up to maxAttempts times, waiting delay between
// retries while honoring ctx cancellation so host shutdown or source switches
// do not block on stale ScreenCaptureKit lookups.
func RetryUntilFoundCtx[T any](
	ctx context.Context,
	maxAttempts int,
	delay time.Duration,
	check func(attempt int) (val T, found bool, err error),
) (T, bool, error) {
	var zero T
	if ctx == nil {
		ctx = context.Background()
	}
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return zero, false, err
		}
		val, found, err := check(attempt)
		if err != nil {
			return zero, false, err
		}
		if found {
			return val, true, nil
		}
		if attempt+1 < maxAttempts && delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return zero, false, ctx.Err()
			case <-timer.C:
			}
		}
	}
	return zero, false, nil
}
