package capture

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"
)

func TestFitCaptureSizeAspectAndOrientation(t *testing.T) {
	// 1. Portrait Fit to Phone (786x1704 @ 2x = 1572x3408) with stale landscape
	//    bounding box (1662x1080) must rotate box to portrait and match source ratio with 0 black bars.
	w, h := FitCaptureSize(1572, 3408, 1662, 1080)
	if w >= h {
		t.Fatalf("expected portrait output (w < h), got %dx%d", w, h)
	}
	if w%2 != 0 || h%2 != 0 {
		t.Fatalf("expected even dimensions, got %dx%d", w, h)
	}
	srcRatio := 1572.0 / 3408.0
	gotRatio := float64(w) / float64(h)
	if math.Abs(gotRatio/srcRatio-1.0) > 0.01 {
		t.Fatalf("aspect ratio distorted: want %.4f got %.4f (%dx%d)", srcRatio, gotRatio, w, h)
	}
	if h > 1662 || w > 1080 {
		t.Fatalf("expected output within rotated 1080x1662 box, got %dx%d", w, h)
	}

	// 2. Unconstrained portrait Fit to Phone preserves crisp native 2x pixels (<= 4K).
	pw, ph := FitCaptureSize(1572, 3408, 0, 0)
	if pw != 1572 || ph != 3408 {
		t.Fatalf("expected native 1572x3408, got %dx%d", pw, ph)
	}

	// 3. Unconstrained 5K landscape display caps cleanly to 4K (3840x2160).
	lw, lh := FitCaptureSize(5120, 2880, 0, 0)
	if lw != 3840 || lh != 2160 {
		t.Fatalf("expected 3840x2160 cap for 5K, got %dx%d", lw, lh)
	}

	// 4. Portrait single window inside landscape cap keeps portrait aspect without letterboxing.
	ww, wh := FitCaptureSize(900, 1600, 1920, 1080)
	if ww != 900 || wh != 1600 {
		t.Fatalf("expected unscaled 900x1600 portrait window, got %dx%d", ww, wh)
	}

	// 5. Invalid source dimensions fall back safely to 1280x720.
	fw, fh := FitCaptureSize(0, -1, 1920, 1080)
	if fw != 1280 || fh != 720 {
		t.Fatalf("expected 1280x720 fallback, got %dx%d", fw, fh)
	}
}

func TestRetryUntilFoundBounded(t *testing.T) {
	// Succeeds on 4th attempt and sleeps exactly 3 times.
	sleeps := 0
	attempts := 0
	val, found, err := RetryUntilFound(20, 100*time.Millisecond, func(_ time.Duration) {
		sleeps++
	}, func(attempt int) (int, bool, error) {
		attempts++
		if attempt == 3 {
			return 42, true, nil
		}
		return 0, false, nil
	})
	if err != nil || !found || val != 42 || attempts != 4 || sleeps != 3 {
		t.Fatalf("unexpected retry result: val=%d found=%v err=%v attempts=%d sleeps=%d", val, found, err, attempts, sleeps)
	}

	// Never found stops cleanly at maxAttempts.
	sleeps = 0
	attempts = 0
	_, found, err = RetryUntilFound(5, 10*time.Millisecond, func(_ time.Duration) {
		sleeps++
	}, func(_ int) (int, bool, error) {
		attempts++
		return 0, false, nil
	})
	if err != nil || found || attempts != 5 || sleeps != 4 {
		t.Fatalf("expected bounded exhaustion at 5 attempts / 4 sleeps, got found=%v err=%v attempts=%d sleeps=%d", found, err, attempts, sleeps)
	}

	// Hard error aborts immediately without further retries.
	wantErr := errors.New("tcc denied")
	attempts = 0
	_, found, err = RetryUntilFound(10, 10*time.Millisecond, func(_ time.Duration) {}, func(_ int) (int, bool, error) {
		attempts++
		return 0, false, wantErr
	})
	if !errors.Is(err, wantErr) || found || attempts != 1 {
		t.Fatalf("expected immediate hard error abort, got found=%v err=%v attempts=%d", found, err, attempts)
	}
}

func TestRetryUntilFoundCtxHonorsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	attempts := 0
	start := time.Now()
	go func() {
		time.Sleep(25 * time.Millisecond)
		cancel()
	}()
	_, found, err := RetryUntilFoundCtx(ctx, 20, 500*time.Millisecond, func(_ int) (int, bool, error) {
		attempts++
		return 0, false, nil
	})
	elapsed := time.Since(start)
	if !errors.Is(err, context.Canceled) || found || attempts != 1 {
		t.Fatalf("expected immediate context.Canceled after 1 attempt, got found=%v err=%v attempts=%d", found, err, attempts)
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("RetryUntilFoundCtx blocked for %v despite cancellation", elapsed)
	}
}
