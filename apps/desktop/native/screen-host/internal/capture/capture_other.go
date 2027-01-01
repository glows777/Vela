//go:build !darwin

package capture

import "errors"

func Load() error                           { return errors.New("ScreenCaptureKit is only supported on macOS") }
func ListDisplays() ([]DisplayInfo, error)  { return nil, errors.New("unsupported platform") }
func ListWindows() ([]WindowInfo, error)    { return nil, errors.New("unsupported platform") }
func MainDisplayID() uint32                 { return 0 }
func Start(_ Options) (Stream, error)       { return nil, errors.New("ScreenCaptureKit is only supported on macOS") }
