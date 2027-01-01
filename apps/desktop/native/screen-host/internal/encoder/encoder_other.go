//go:build !darwin

package encoder

import "errors"

// New returns an error on non-darwin platforms where VideoToolbox is unavailable.
func New(_ Config) (VideoEncoder, error) {
	return nil, errors.New("VideoToolbox hardware encoder is only supported on macOS")
}
