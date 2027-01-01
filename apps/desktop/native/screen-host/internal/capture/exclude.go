package capture

import "sync"

var exclState struct {
	mu      sync.Mutex
	ids     []uint32
	version uint64
}

// GetExcludedWindows returns a snapshot of CGWindowIDs currently excluded from
// all ScreenCaptureKit display streams (e.g. privacy curtain panels).
func GetExcludedWindows() []uint32 {
	ids, _ := getExcludedWindowsWithVersion()
	return ids
}

func getExcludedWindowsWithVersion() ([]uint32, uint64) {
	exclState.mu.Lock()
	defer exclState.mu.Unlock()
	if len(exclState.ids) == 0 {
		return nil, exclState.version
	}
	return append([]uint32(nil), exclState.ids...), exclState.version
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
		exclState.version++
		return applyExcludedWindowsLocked(nil)
	}
	copied := append([]uint32(nil), ids...)
	if err := applyExcludedWindowsLocked(copied); err != nil {
		return err
	}
	exclState.ids = copied
	exclState.version++
	return nil
}
