package capture

import (
	"slices"
	"testing"
)

func TestExcludedWindowsRegistryRoundTripAndCopyIsolation(t *testing.T) {
	// Ensure clean baseline even if another test left exclusions set.
	if err := SetExcludedWindows(nil); err != nil {
		t.Fatalf("clear exclusions failed: %v", err)
	}
	if got := GetExcludedWindows(); len(got) != 0 {
		t.Fatalf("expected empty exclusions, got %v", got)
	}

	// Mutating returned slice must not affect internal registry.
	exclState.mu.Lock()
	exclState.ids = []uint32{1001, 1002}
	exclState.mu.Unlock()
	t.Cleanup(func() { _ = SetExcludedWindows(nil) })

	snap := GetExcludedWindows()
	if !slices.Equal(snap, []uint32{1001, 1002}) {
		t.Fatalf("expected [1001 1002], got %v", snap)
	}
	snap[0] = 9999
	snap2 := GetExcludedWindows()
	if !slices.Equal(snap2, []uint32{1001, 1002}) {
		t.Fatalf("mutating snapshot leaked into global exclusion store: %v", snap2)
	}

	if err := SetExcludedWindows(nil); err != nil {
		t.Fatalf("SetExcludedWindows(nil) failed: %v", err)
	}
	got, verAfterClear := getExcludedWindowsWithVersion()
	if len(got) != 0 {
		t.Fatalf("expected empty exclusions after clear, got %v", got)
	}
	if err := SetExcludedWindows(nil); err != nil {
		t.Fatalf("second SetExcludedWindows(nil) failed: %v", err)
	}
	_, verNext := getExcludedWindowsWithVersion()
	if verNext <= verAfterClear {
		t.Fatalf("expected exclusion version to advance monotonically (%d -> %d)", verAfterClear, verNext)
	}
}
