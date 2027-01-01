//go:build darwin

package permissions

import (
	"fmt"
	"sync"

	"github.com/ebitengine/purego"
)

var tcc struct {
	once sync.Once
	err  error

	cgPreflight func() bool
	axTrusted   func() bool
}

func loadTCC() error {
	tcc.once.Do(func() {
		cg, err := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_NOW|purego.RTLD_GLOBAL)
		if err != nil {
			tcc.err = fmt.Errorf("dlopen CoreGraphics: %w", err)
			return
		}
		if p, err := purego.Dlsym(cg, "CGPreflightScreenCaptureAccess"); err == nil && p != 0 {
			purego.RegisterFunc(&tcc.cgPreflight, p)
		} else {
			tcc.err = fmt.Errorf("dlsym CGPreflightScreenCaptureAccess: %w", err)
			return
		}

		as, err := purego.Dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", purego.RTLD_NOW|purego.RTLD_GLOBAL)
		if err != nil {
			tcc.err = fmt.Errorf("dlopen ApplicationServices: %w", err)
			return
		}
		if p, err := purego.Dlsym(as, "AXIsProcessTrusted"); err == nil && p != 0 {
			purego.RegisterFunc(&tcc.axTrusted, p)
		} else {
			tcc.err = fmt.Errorf("dlsym AXIsProcessTrusted: %w", err)
			return
		}
	})
	return tcc.err
}

// Probe performs non-blocking macOS TCC checks without triggering any system
// consent dialog.
func Probe() (Status, error) {
	if err := loadTCC(); err != nil {
		return Status{
			ScreenRecording: StateUnknown,
			Accessibility:   StateUnknown,
		}, err
	}
	return Status{
		ScreenRecording: boolToState(tcc.cgPreflight()),
		Accessibility:   boolToState(tcc.axTrusted()),
	}, nil
}
