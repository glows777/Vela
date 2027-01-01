package main

import "testing"

func TestValidateLoopbackAddr(t *testing.T) {
	for _, okAddr := range []string{"127.0.0.1:12345", "[::1]:54321", "localhost:8080", "127.0.0.2:9000"} {
		if err := validateLoopbackAddr(okAddr); err != nil {
			t.Fatalf("expected loopback addr %q to be allowed, got error: %v", okAddr, err)
		}
	}
	for _, badAddr := range []string{"100.92.149.22:8443", "192.168.1.5:8080", "0.0.0.0:1234", "example.com:443", "127.0.0.1"} {
		if err := validateLoopbackAddr(badAddr); err == nil {
			t.Fatalf("expected non-loopback/invalid addr %q to be rejected", badAddr)
		}
	}
}
