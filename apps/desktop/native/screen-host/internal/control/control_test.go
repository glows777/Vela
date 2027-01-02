package control

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

// TestHelperProcess acts as a deterministic fake `vela-screen-control --stdio-bridge`
// subprocess when GO_WANT_CONTROL_HELPER=1.
func TestHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_CONTROL_HELPER") != "1" {
		return
	}
	defer os.Exit(0)

	crashFirst := os.Getenv("HELPER_CRASH_ONCE") == "1"
	echoSecret := os.Getenv("HELPER_ECHO_SECRET") == "1"
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64*1024), MaxResponseLineBytes)
	enc := json.NewEncoder(os.Stdout)
	changeCount := 10

	for sc.Scan() {
		var req bridgeRequest
		if err := json.Unmarshal(sc.Bytes(), &req); err != nil {
			_ = enc.Encode(bridgeResponse{ID: 0, OK: false, Error: "malformed_json"})
			continue
		}
		if crashFirst && req.Op == "lock_status" {
			os.Exit(1)
		}
		switch req.Op {
		case "pointer", "scroll", "scroll_to", "key", "close_window", "lock_now":
			_ = enc.Encode(bridgeResponse{ID: req.ID, OK: true})
		case "text":
			if req.Text != nil && len([]rune(*req.Text)) > textChunkMaxRunes {
				_ = enc.Encode(bridgeResponse{ID: req.ID, OK: false, Error: "chunk_too_large"})
				continue
			}
			_ = enc.Encode(bridgeResponse{ID: req.ID, OK: true})
		case "windows_list":
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{
					Windows: []ipc.WindowSummary{
						{
							ID:        101,
							PID:       500,
							App:       "Safari",
							BundleID:  "com.apple.Safari",
							Title:     "Vela",
							Bounds:    ipc.Rect{X: 0, Y: 0, Width: 1200, Height: 800},
							DisplayID: 1,
							Focused:   true,
							Icon:      "iVBORw0KGgo=",
						},
					},
				},
			})
		case "clipboard_get":
			txt := "mac-text"
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{ChangeCount: changeCount, Transient: false, Text: &txt},
			})
		case "clipboard_set":
			changeCount++
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{ChangeCount: changeCount},
			})
		case "lock_status":
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{Locked: false},
			})
		case "lock_capture":
			jpg := base64.StdEncoding.EncodeToString([]byte{0xff, 0xd8, 0xff, 0xd9})
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{Width: 640, Height: 360, JPEGBase64: jpg},
			})
		case "unlock":
			if os.Getenv("HELPER_SLOW_UNLOCK") == "1" {
				time.Sleep(250 * time.Millisecond)
			}
			if echoSecret {
				_ = enc.Encode(bridgeResponse{
					ID:    req.ID,
					OK:    false,
					Error: "failed with password=" + req.Password,
				})
				continue
			}
			_ = enc.Encode(bridgeResponse{
				ID: req.ID,
				OK: true,
				Data: &bridgeResponseData{Status: "not_locked"},
			})
		default:
			_ = enc.Encode(bridgeResponse{ID: req.ID, OK: false, Error: "unsupported_op"})
		}
	}
}

func makeExecFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestResolveBinaryPathPriority(t *testing.T) {
	tmp := t.TempDir()
	envBin := filepath.Join(tmp, "override", "vela-screen-control")
	siblingBin := filepath.Join(tmp, "app", "bin", "vela-screen-control")
	hostExe := filepath.Join(tmp, "app", "bin", "vela-screen-host")
	devExe := filepath.Join(tmp, "repo", "apps", "desktop", "native", "screen-host", "bin", "vela-screen-host")
	devBin := filepath.Join(tmp, "repo", "apps", "desktop", "native", "screen-control", "bin", "vela-screen-control")

	makeExecFile(t, envBin)
	makeExecFile(t, siblingBin)
	makeExecFile(t, devBin)

	// Priority 1: VELA_SCREEN_CONTROL_BIN
	got := resolveBinaryPathWith(func(k string) string {
		if k == EnvControlBin {
			return envBin
		}
		return ""
	}, hostExe, tmp)
	if got != envBin {
		t.Fatalf("expected env override %s, got %s", envBin, got)
	}

	// Non-executable env override returns empty (does not silently fall through).
	nonExec := filepath.Join(tmp, "non-exec")
	_ = os.WriteFile(nonExec, []byte("x"), 0o644)
	if got := resolveBinaryPathWith(func(k string) string {
		if k == EnvControlBin {
			return nonExec
		}
		return ""
	}, hostExe, tmp); got != "" {
		t.Fatalf("expected empty for non-executable override, got %s", got)
	}

	// Priority 2: Sibling binary beside executable.
	if got := resolveBinaryPathWith(func(string) string { return "" }, hostExe, tmp); got != siblingBin {
		t.Fatalf("expected sibling %s, got %s", siblingBin, got)
	}

	// Priority 3: Dev path relative to executable.
	if got := resolveBinaryPathWith(func(string) string { return "" }, devExe, tmp); got != devBin {
		t.Fatalf("expected dev binary %s, got %s", devBin, got)
	}

	// Missing everywhere returns empty string for honest degradation.
	if got := resolveBinaryPathWith(func(string) string { return "" }, filepath.Join(tmp, "empty", "host"), filepath.Join(tmp, "empty")); got != "" {
		t.Fatalf("expected empty when missing, got %s", got)
	}
}

func newFakeHelperClient(t *testing.T, extraEnv ...string) *StdioClient {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	c := NewStdioClient(exe, "-test.run=TestHelperProcess", "--")
	c.env = append(os.Environ(), append([]string{"GO_WANT_CONTROL_HELPER=1"}, extraEnv...)...)
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestStdioClientRoundTripAutoRestartAndSecretRedaction(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c := newFakeHelperClient(t)

	if err := c.Pointer(ctx, PointerRequest{Action: "click", X: 0.5, Y: 0.5, Fresh: true}); err != nil {
		t.Fatalf("Pointer: %v", err)
	}
	wins, err := c.WindowsList(ctx)
	if err != nil || len(wins) != 1 || wins[0].Icon != "iVBORw0KGgo=" {
		t.Fatalf("WindowsList icon round-trip failed: wins=%+v err=%v", wins, err)
	}
	cc, err := c.ClipboardSet(ctx, "copied-from-viewer")
	if err != nil || cc != 11 {
		t.Fatalf("ClipboardSet: cc=%d err=%v", cc, err)
	}
	snap, err := c.ClipboardGet(ctx)
	if err != nil || snap.Text != "mac-text" || snap.ChangeCount != 11 {
		t.Fatalf("ClipboardGet: %+v err=%v", snap, err)
	}
	frame, err := c.LockCapture(ctx, 1, 640, 0.72)
	if err != nil || frame.Width != 640 || len(frame.JPEG) != 4 {
		t.Fatalf("LockCapture: %+v err=%v", frame, err)
	}
	res, err := c.Unlock(ctx, "SomePassword!123")
	if err != nil || res.Status != "not_locked" {
		t.Fatalf("Unlock: %+v err=%v", res, err)
	}

	// Secret canary MUST be redacted if helper ever echoes it in an error.
	canary := "CanaryUnlockSecret#9876!"
	cEcho := newFakeHelperClient(t, "HELPER_ECHO_SECRET=1")
	uRes, uErr := cEcho.Unlock(ctx, canary)
	if uErr == nil {
		t.Fatal("expected error from secret-echoing helper")
	}
	if strings.Contains(uErr.Error(), canary) || strings.Contains(uRes.Message, canary) {
		t.Fatalf("password canary leaked! err=%q msg=%q", uErr.Error(), uRes.Message)
	}

	// Unexpected child exit recovers cleanly on subsequent call.
	cCrash := newFakeHelperClient(t, "HELPER_CRASH_ONCE=1")
	if _, err := cCrash.LockStatus(ctx); err == nil {
		t.Fatal("expected error when helper crashes mid-call")
	}
	// Remove crash trigger via env update for next auto-spawned process.
	cCrash.env = append(os.Environ(), "GO_WANT_CONTROL_HELPER=1")
	locked, err := cCrash.LockStatus(ctx)
	if err != nil || locked {
		t.Fatalf("expected auto-restart to succeed, locked=%v err=%v", locked, err)
	}

	// Large text (> textChunkMaxRunes) splits cleanly into bounded UTF-8 rune chunks without truncating.
	longText := strings.Repeat("a你", 350) // 700 runes -> 3 chunks (256 + 256 + 188)
	chunks := splitUTF8ByRunes(longText, textChunkMaxRunes)
	if len(chunks) != 3 || strings.Join(chunks, "") != longText {
		t.Fatalf("unexpected rune chunking: count=%d reconstructedEqual=%v", len(chunks), strings.Join(chunks, "") == longText)
	}
	if err := c.Text(ctx, TextRequest{Text: longText}); err != nil {
		t.Fatalf("Text(longText): %v", err)
	}

	// Close terminates child cleanly and rejects subsequent calls.
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := c.Pointer(ctx, PointerRequest{Action: "move", X: 0.1, Y: 0.2}); err == nil {
		t.Fatal("expected error after Close")
	}
}

func TestStdioClientUnlockDoesNotBlockLockCaptureOrLockNow(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c := newFakeHelperClient(t, "HELPER_SLOW_UNLOCK=1")

	// Warm up persistent child first.
	if _, err := c.LockStatus(ctx); err != nil {
		t.Fatalf("warmup LockStatus: %v", err)
	}

	unlockDone := make(chan error, 1)
	go func() {
		res, err := c.Unlock(ctx, "slow-unlock-secret")
		if err != nil {
			unlockDone <- err
			return
		}
		if res.Status != "not_locked" {
			unlockDone <- err
			return
		}
		unlockDone <- nil
	}()

	// Give Unlock a head start so its dedicated child is sleeping inside unlock.
	time.Sleep(30 * time.Millisecond)

	t0 := time.Now()
	if frame, err := c.LockCapture(ctx, 1, 640, 0.72); err != nil || frame.Width != 640 {
		t.Fatalf("LockCapture blocked or failed during Unlock: frame=%+v err=%v", frame, err)
	}
	if err := c.LockNow(ctx); err != nil {
		t.Fatalf("LockNow blocked or failed during Unlock: %v", err)
	}
	if elapsed := time.Since(t0); elapsed >= 180*time.Millisecond {
		t.Fatalf("LockCapture + LockNow were blocked by slow Unlock (%v >= 180ms)", elapsed)
	}

	if err := <-unlockDone; err != nil {
		t.Fatalf("slow Unlock failed: %v", err)
	}
}
