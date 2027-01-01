//go:build !darwin

package main

func runWithMainLoop(work func() error) error {
	return work()
}
