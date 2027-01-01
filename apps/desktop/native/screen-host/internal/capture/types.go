package capture

import (
	"context"
	"errors"
	"time"
)

const (
	// Pix420v is kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ('420v').
	Pix420v uint32 = 0x34323076
	// Pix420f is kCVPixelFormatType_420YpCbCr8BiPlanarFullRange ('420f').
	Pix420f uint32 = 0x34323066
	// PixBGRA is kCVPixelFormatType_32BGRA ('BGRA').
	PixBGRA uint32 = 0x42475241
)

// ErrSourceNotFound is returned when the requested display or window does not exist.
var ErrSourceNotFound = errors.New("capture source not found")

// CGRect matches CoreGraphics CGRect.
type CGRect struct {
	X, Y, W, H float64
}

// DisplayInfo describes an active macOS display.
type DisplayInfo struct {
	DisplayID uint32
	Name      string
	Width     int
	Height    int
	Scale     float64
	Primary   bool
	Frame     CGRect
}

// WindowInfo describes an on-screen window available for single-window capture.
type WindowInfo struct {
	WindowID  uint32
	PID       int32
	App       string
	BundleID  string
	Title     string
	Layer     int
	Frame     CGRect
	DisplayID uint32
}

// Frame is a retained video frame (CVPixelBuffer on macOS).
type Frame interface {
	PixelBuffer() uintptr
	Size() (w, h int)
	EncodeJPEG(maxWidth int, quality int) ([]byte, int, int, error)
	Retain()
	Release()
}

// Options configures a capture stream.
type Options struct {
	Ctx                    context.Context
	DisplayID              uint32
	WindowID               uint32
	Width                  int
	Height                 int
	FPS                    int
	PixelFormat            uint32 // 0 defaults to Pix420v; use PixBGRA for HEVC 4:4:4
	HideCursor             bool
	Audio                  bool
	SourceRect             *CGRect
	ColorSpaceSRGB         bool
	IgnoreGlobalExclusions bool
	OnFrame                func(Frame)
	// OnAlive fires on every SCStream video callback (including SCFrameStatusIdle)
	// so the stall watchdog treats idle/static desktops as live instead of rebuilding.
	OnAlive    func()
	OnAudioPCM func([]float32)
	OnStop     func(error)
}

// Stream is a live capture stream that delivers video (and optionally audio) frames.
type Stream interface {
	Size() (w, h int)
	AudioActive() bool
	LastSampleAt() time.Time
	Reconfigure(width, height, fps int) error
	Stop()
}
