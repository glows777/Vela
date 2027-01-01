package capture

import "sync"

var exclState struct {
	mu  sync.Mutex
	ids []uint32
}

// GetExcludedWindows returns a snapshot of CGWindowIDs currently excluded from
// all ScreenCaptureKit display streams (e.g. privacy curtain panels).
func GetExcludedWindows() []uint32 {
	exclState.mu.Lock()
	defer exclState.mu.Unlock()
	if len(exclState.ids) == 0 {
		return nil
	}
	return append([]uint32(nil), exclState.ids...)
}

// SetExcludedWindows updates the global display capture exclusion set and
// propagates it live to every running display SCStream via updateContentFilter.
// Passing nil or an empty slice clears all exclusions immediately (even while
// the screen is locked and SCShareableContent lists no displays).
func SetExcludedWindows(ids []uint32) error {
	exclState.mu.Lock()
	defer exclState.mu.Unlock()

	if len(ids) == 0 {
		exclState.ids = nil
		return applyExcludedWindowsLocked(nil)
	}
	copied := append([]uint32(nil), ids...)
	if err := applyExcludedWindowsLocked(copied); err != nil {
		return err
	}
	exclState.ids = copied
	return nil
}
