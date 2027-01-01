//go:build darwin

package main

import (
	"errors"
	"strings"
	"testing"
)

func TestRunWithMainLoopSurfacesInitError(t *testing.T) {
	sentinel := errors.New("dlopen AppKit failed")
	workCalled := false
	err := runWithMainLoopWithLoader(
		func() error { return sentinel },
		func() error {
			workCalled = true
			return nil
		},
	)
	if workCalled {
		t.Fatal("work must not execute silently when main run loop initialization fails")
	}
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected wrapped sentinel error, got %v", err)
	}
	if !strings.Contains(err.Error(), "initialize macOS main run loop") {
		t.Fatalf("expected contextual error message, got %q", err.Error())
	}
}
