package privacy

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/capture"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/ipc"
)

func TestEvaluateCheckerboardExactAndNoFalsePositives(t *testing.T) {
	cb := RenderSyntheticCheckerboardBGRA()
	ev := EvaluateCheckerboard(cb, ProbeSide, ProbeSide)
	if !ev.Detected || ev.MatchedCells != 16 || ev.TotalCells != 16 {
		t.Fatalf("expected 16/16 checkerboard match, got %+v", ev)
	}

	// Pure black must score 0/16.
	black := make([]byte, ProbeSide*ProbeSide*4)
	evBlack := EvaluateCheckerboard(black, ProbeSide, ProbeSide)
	if evBlack.Detected || evBlack.MatchedCells != 0 {
		t.Fatalf("expected 0/16 on pure black, got %+v", evBlack)
	}

	// Solid near-black neutral gray (12,12,12) must score 0/16 (chroma check).
	gray := make([]byte, ProbeSide*ProbeSide*4)
	for i := 0; i < len(gray); i += 4 {
		gray[i], gray[i+1], gray[i+2], gray[i+3] = 12, 12, 12, 255
	}
	evGray := EvaluateCheckerboard(gray, ProbeSide, ProbeSide)
	if evGray.Detected || evGray.MatchedCells != 0 {
		t.Fatalf("expected 0/16 on solid gray (12,12,12), got %+v", evGray)
	}

	// Vivid emerald backing window (0, 220, 120) must score 0/16.
	green := make([]byte, ProbeSide*ProbeSide*4)
	for i := 0; i < len(green); i += 4 {
		green[i], green[i+1], green[i+2], green[i+3] = 120, 220, 0, 255
	}
	evGreen := EvaluateCheckerboard(green, ProbeSide, ProbeSide)
	if evGreen.Detected || evGreen.MatchedCells != 0 {
		t.Fatalf("expected 0/16 on green backing, got %+v", evGreen)
	}
}

func TestEscHoldFSMIgnoresSyntheticSentinelAndTriggersAt1500ms(t *testing.T) {
	fsm := NewEscHoldFSM(1500 * time.Millisecond)
	t0 := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)

	// Remote synthetic Esc (0x56454C415343524E) held for 3 seconds MUST be ignored.
	if fsm.OnKeyEvent(EscKeyCode, true, false, SyntheticEventSentinel, t0) {
		t.Fatalf("synthetic Esc down must not trigger")
	}
	if fsm.OnKeyEvent(EscKeyCode, true, true, SyntheticEventSentinel, t0.Add(3*time.Second)) {
		t.Fatalf("synthetic Esc repeat after 3s must not trigger")
	}
	if fsm.IsHeld(t0.Add(3 * time.Second)) {
		t.Fatalf("synthetic Esc must never arm hold timer")
	}

	// Non-Esc physical key ignored.
	if fsm.OnKeyEvent(36, true, false, 0, t0) || fsm.IsHeld(t0.Add(2*time.Second)) {
		t.Fatalf("non-Esc key must be ignored")
	}

	// Physical Esc held 1400ms then released -> does NOT trigger.
	fsm.OnKeyEvent(EscKeyCode, true, false, 0, t0)
	if fsm.IsHeld(t0.Add(1400 * time.Millisecond)) {
		t.Fatalf("1400ms hold must not trigger 1500ms threshold")
	}
	fsm.OnKeyEvent(EscKeyCode, false, false, 0, t0.Add(1450*time.Millisecond))
	if fsm.IsHeld(t0.Add(2 * time.Second)) {
		t.Fatalf("released Esc must reset timer")
	}

	// Physical Esc held >= 1500ms; interleaved synthetic Esc keyUp MUST NOT cancel physical hold!
	t1 := t0.Add(5 * time.Second)
	fsm.OnKeyEvent(EscKeyCode, true, false, 0, t1)
	fsm.OnKeyEvent(EscKeyCode, false, false, SyntheticEventSentinel, t1.Add(800*time.Millisecond))
	if !fsm.IsHeld(t1.Add(1500 * time.Millisecond)) {
		t.Fatalf("expected physical Esc to trigger at 1500ms despite interleaved synthetic keyUp")
	}

	// Degraded polling mode fallback (no event tap permission).
	pollFSM := NewEscHoldFSM(1500 * time.Millisecond)
	if pollFSM.OnPollState(true, t0) {
		t.Fatalf("poll should not trigger at 0ms")
	}
	if !pollFSM.DegradedPolling() {
		t.Fatalf("expected DegradedPolling() == true")
	}
	if !pollFSM.OnPollState(true, t0.Add(1500*time.Millisecond)) {
		t.Fatalf("expected degraded polling fallback to trigger at 1500ms")
	}

	// Regression (Secure Event Input): a brief Esc press sampled while polling
	// MUST NOT ghost-trigger 1.5s later once Secure Event Input closes and
	// monitoring returns to the event tap.
	seiFSM := NewEscHoldFSM(1500 * time.Millisecond)
	if seiFSM.OnPollState(true, t0) {
		t.Fatalf("brief Esc in password prompt must not trigger immediately")
	}
	seiFSM.OnExitPolling(false)
	if seiFSM.DegradedPolling() {
		t.Fatalf("expected DegradedPolling() == false after OnExitPolling")
	}
	if seiFSM.IsHeld(t0.Add(2 * time.Second)) {
		t.Fatalf("stale polling downSince MUST NOT ghost-trigger local_escape after leaving Secure Event Input")
	}
}

// Helper subprocess entrypoint for Manager tests (runs on any OS).
func TestHelperProcessPrivacyCurtain(t *testing.T) {
	mode := os.Getenv("VELA_TEST_PRIVACY_HELPER")
	if mode == "" {
		return
	}
	enc := json.NewEncoder(os.Stdout)
	if mode == "no_physical_screen" {
		_ = enc.Encode(HelperEvent{Event: "error", Reason: "no_physical_screen"})
		os.Exit(1)
	}
	if mode == "stall_ready" {
		// Wait until stdin closes so Manager.OnHostLocked() can test cancelling an in-flight proving helper.
		buf := make([]byte, 64)
		for {
			if _, err := os.Stdin.Read(buf); err != nil {
				os.Exit(0)
			}
		}
	}
	_ = enc.Encode(HelperEvent{
		Event:          "ready",
		WindowIDs:      []uint32{7001, 7002},
		ProbeDisplayID: 1,
		ProbeRect:      &capture.CGRect{X: 1768, Y: 1137, W: ProbeSide, H: ProbeSide},
		EscTapMode:     "event_tap",
		StoleFocus:     false,
	})

	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var cmd HelperCommand
		if json.Unmarshal(sc.Bytes(), &cmd) != nil {
			continue
		}
		switch cmd.Cmd {
		case "raise":
			_ = enc.Encode(HelperEvent{Event: "raised"})
			if mode == "local_escape" {
				go func() {
					time.Sleep(60 * time.Millisecond)
					_ = enc.Encode(HelperEvent{Event: "lowered", Reason: "local_escape"})
					os.Exit(0)
				}()
			} else if mode == "ttl_expired" {
				go func() {
					time.Sleep(60 * time.Millisecond)
					_ = enc.Encode(HelperEvent{Event: "lowered", Reason: "ttl_expired"})
					os.Exit(0)
				}()
			} else if mode == "displays_changed" {
				go func() {
					time.Sleep(60 * time.Millisecond)
					_ = enc.Encode(HelperEvent{Event: "lowered", Reason: "displays_changed"})
					os.Exit(0)
				}()
			}
		case "lower":
			_ = enc.Encode(HelperEvent{Event: "lowered", Reason: cmd.Reason})
			os.Exit(0)
		}
	}
	os.Exit(0)
}

func makeFakePrivacyBuildCmd(mode string) func(time.Duration, time.Duration) (*exec.Cmd, error) {
	return func(_, _ time.Duration) (*exec.Cmd, error) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperProcessPrivacyCurtain$")
		cmd.Env = append(os.Environ(), "VELA_TEST_PRIVACY_HELPER="+mode)
		return cmd, nil
	}
}

func TestManagerSelfProofPassFailLocalEscapeTTLAndLock(t *testing.T) {
	supportedTrue := true
	solidGreen := make([]byte, ProbeSide*ProbeSide*4)
	for i := 0; i < len(solidGreen); i += 4 {
		solidGreen[i], solidGreen[i+1], solidGreen[i+2], solidGreen[i+3] = 120, 220, 0, 255
	}
	checkerboard := RenderSyntheticCheckerboardBGRA()

	// 1. Passing self-proof (16/16 -> 0/16), heartbeat renewal, and lock-screen auto-lower.
	var exclMu sync.Mutex
	var exclLog [][]uint32
	var locked atomic.Bool
	mgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 10 * time.Millisecond,
		TTL:         4 * time.Second,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(ids []uint32) error {
			exclMu.Lock()
			exclLog = append(exclLog, append([]uint32(nil), ids...))
			exclMu.Unlock()
			return nil
		},
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, useExcl bool) ([]byte, error) {
			if !useExcl {
				return checkerboard, nil
			}
			return solidGreen, nil
		},
		IsLocked: func() bool { return locked.Load() },
	})

	st := mgr.Enable(context.Background())
	if st.State != "on" || !st.Supported {
		t.Fatalf("expected privacy state 'on', got %+v", st)
	}
	proof := mgr.LastProof()
	if proof == nil || proof.ControlMatched != 16 || proof.ExcludedMatched != 0 || proof.StoleFocus {
		t.Fatalf("unexpected proof result: %+v", proof)
	}
	if !mgr.Heartbeat() {
		t.Fatalf("expected Heartbeat() == true while on")
	}

	// Lock screen tears down curtain and clears exclusions; unlock does NOT auto-raise.
	locked.Store(true)
	changed, lockSt := mgr.OnHostLocked()
	if !changed || lockSt.State != "off" || lockSt.Reason != "screen_locked" {
		t.Fatalf("expected screen_locked lower, got changed=%v st=%+v", changed, lockSt)
	}
	if mgr.Heartbeat() {
		t.Fatalf("Heartbeat() MUST return false while off (never re-raise after lock)")
	}
	locked.Store(false)
	if mgr.Status().State != "off" {
		t.Fatalf("unlock MUST NOT auto-raise curtain")
	}
	exclMu.Lock()
	if len(exclLog) < 2 || len(exclLog[0]) != 2 || len(exclLog[len(exclLog)-1]) != 0 {
		t.Fatalf("expected exclusion set then cleared on lock, log=%v", exclLog)
	}
	exclMu.Unlock()

	// 2. Failed excluded self-proof (checkerboard leaked into capture) -> honest unsupported + cleared exclusions.
	var failExclCleared atomic.Bool
	failMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 10 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(ids []uint32) error {
			if len(ids) == 0 {
				failExclCleared.Store(true)
			}
			return nil
		},
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, _ bool) ([]byte, error) {
			return checkerboard, nil // Leaked into excluded capture!
		},
		IsLocked: func() bool { return false },
	})
	failSt := failMgr.Enable(context.Background())
	if failSt.State != "unsupported" || failSt.Supported || !failExclCleared.Load() {
		t.Fatalf("expected unsupported + cleared exclusions on leaked probe, got %+v cleared=%v", failSt, failExclCleared.Load())
	}

	// 3. Asynchronous local_escape, ttl_expired, and displays_changed notifications clear exclusions & notify callback.
	for _, escapeMode := range []string{"local_escape", "ttl_expired", "displays_changed"} {
		changeCh := make(chan ipc.PrivacyStatus, 1)
		var cleared atomic.Bool
		escMgr := NewManager(ManagerOptions{
			Supported:   &supportedTrue,
			SettleDelay: 10 * time.Millisecond,
			BuildCmd:    makeFakePrivacyBuildCmd(escapeMode),
			SetExcluded: func(ids []uint32) error {
				if len(ids) == 0 {
					cleared.Store(true)
				}
				return nil
			},
			ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, useExcl bool) ([]byte, error) {
				if !useExcl {
					return checkerboard, nil
				}
				return solidGreen, nil
			},
			IsLocked:      func() bool { return false },
			OnStateChange: func(s ipc.PrivacyStatus) { changeCh <- s },
		})
		if s := escMgr.Enable(context.Background()); s.State != "on" {
			t.Fatalf("%s: expected state 'on', got %+v", escapeMode, s)
		}
		select {
		case next := <-changeCh:
			if next.State != "off" || next.Reason != escapeMode || !cleared.Load() {
				t.Fatalf("%s: expected off with reason=%s and exclusions cleared, got %+v cleared=%v", escapeMode, escapeMode, next, cleared.Load())
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("%s: timed out waiting for async lower callback", escapeMode)
		}
	}
}

func TestSameScreenLayoutDetectsHotPlugRemoveAndResize(t *testing.T) {
	a := []ScreenLayoutEntry{
		{DisplayID: 1, X: 0, Y: 0, W: 1800, H: 1169},
		{DisplayID: 2, X: -153, Y: -1080, W: 1920, H: 1080},
	}
	// Order-independent equality.
	reordered := []ScreenLayoutEntry{a[1], a[0]}
	if !SameScreenLayout(a, reordered) {
		t.Fatalf("expected reordered identical layout to match")
	}
	// Added physical display.
	added := append(append([]ScreenLayoutEntry(nil), a...), ScreenLayoutEntry{DisplayID: 3, X: 1800, Y: 0, W: 1920, H: 1080})
	if SameScreenLayout(a, added) {
		t.Fatalf("expected newly connected monitor to be detected as layout change")
	}
	// Removed physical display.
	if SameScreenLayout(a, a[:1]) {
		t.Fatalf("expected disconnected monitor to be detected as layout change")
	}
	// Resized display.
	resized := []ScreenLayoutEntry{a[0], {DisplayID: 2, X: -153, Y: -1080, W: 2560, H: 1440}}
	if SameScreenLayout(a, resized) {
		t.Fatalf("expected resized monitor to be detected as layout change")
	}
}

func TestManagerLockDuringProvingNoPhysicalScreenAndDisableReasonPreservation(t *testing.T) {
	supportedTrue := true
	solidGreen := make([]byte, ProbeSide*ProbeSide*4)
	for i := 0; i < len(solidGreen); i += 4 {
		solidGreen[i], solidGreen[i+1], solidGreen[i+2], solidGreen[i+3] = 120, 220, 0, 255
	}
	checkerboard := RenderSyntheticCheckerboardBGRA()

	// 1. Clamshell `no_physical_screen` is transient: aborts to 'off' while staying supported=true.
	clamshellMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 10 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("no_physical_screen"),
		SetExcluded: func(_ []uint32) error { return nil },
		IsLocked:    func() bool { return false },
	})
	cs := clamshellMgr.Enable(context.Background())
	if cs.State != "off" || !cs.Supported || cs.Reason != "no_physical_screen" {
		t.Fatalf("expected transient off + supported=true for no_physical_screen, got %+v", cs)
	}

	// 2. Host locks while Enable() is mid-proving -> cancels in-flight helper, returns off + supported=true.
	var locked atomic.Bool
	lockMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 10 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stall_ready"),
		SetExcluded: func(_ []uint32) error { return nil },
		IsLocked:    func() bool { return locked.Load() },
	})
	enableDone := make(chan ipc.PrivacyStatus, 1)
	go func() {
		enableDone <- lockMgr.Enable(context.Background())
	}()
	deadline := time.Now().Add(2 * time.Second)
	for lockMgr.Status().State != "proving" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	locked.Store(true)
	changed, lockedSt := lockMgr.OnHostLocked()
	if !changed || lockedSt.State != "off" || !lockedSt.Supported || lockedSt.Reason != "screen_locked" {
		t.Fatalf("expected OnHostLocked during proving to lower cleanly, got changed=%v st=%+v", changed, lockedSt)
	}
	select {
	case res := <-enableDone:
		if res.State != "off" || !res.Supported {
			t.Fatalf("expected cancelled Enable() to stay off + supported=true, got %+v", res)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("Enable() did not abort promptly when OnHostLocked() fired")
	}

	// 3. Subsequent Disable("viewer_requested") while already off with screen_locked MUST preserve screen_locked.
	presMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 10 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(_ []uint32) error { return nil },
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, useExcl bool) ([]byte, error) {
			if !useExcl {
				return checkerboard, nil
			}
			return solidGreen, nil
		},
		IsLocked: func() bool { return false },
	})
	if st := presMgr.Enable(context.Background()); st.State != "on" {
		t.Fatalf("expected on, got %+v", st)
	}
	_, _ = presMgr.OnHostLocked()
	afterDisable := presMgr.Disable("viewer_requested")
	if afterDisable.State != "off" || afterDisable.Reason != "screen_locked" {
		t.Fatalf("Disable on already-off curtain must preserve screen_locked reason, got %+v", afterDisable)
	}
}

func TestManagerTransientErrorsRevertToRetryableOffWhileRealProofFailureLatchesUnsupported(t *testing.T) {
	supportedTrue := true
	checkerboard := RenderSyntheticCheckerboardBGRA()
	solidGreen := make([]byte, ProbeSide*ProbeSide*4)
	for i := 0; i < len(solidGreen); i += 4 {
		solidGreen[i], solidGreen[i+1], solidGreen[i+2], solidGreen[i+3] = 120, 220, 0, 255
	}

	// 1. Transient probe_control_read_failed (ErrSourceNotFound) -> reverts to retryable 'off' (supported=true),
	//    and a subsequent Enable() retry succeeds cleanly to 'on'.
	var failControl atomic.Bool
	failControl.Store(true)
	mgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 5 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(_ []uint32) error { return nil },
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, useExcl bool) ([]byte, error) {
			if failControl.Load() {
				return nil, capture.ErrSourceNotFound
			}
			if !useExcl {
				return checkerboard, nil
			}
			return solidGreen, nil
		},
		IsLocked: func() bool { return false },
	})

	first := mgr.Enable(context.Background())
	if first.State != "off" || !first.Supported {
		t.Fatalf("expected transient probe error to revert to retryable off + supported=true, got %+v", first)
	}
	if first.Reason == "" {
		t.Fatalf("expected specific failure reason on transient off")
	}

	failControl.Store(false)
	retry := mgr.Enable(context.Background())
	if retry.State != "on" || !retry.Supported {
		t.Fatalf("expected retry after transient error to succeed to 'on', got %+v", retry)
	}
	_ = mgr.Disable("test_done")

	// 2. Transient exclude_windows_failed -> retryable 'off' + supported=true.
	exclMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 5 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(ids []uint32) error {
			if len(ids) > 0 {
				return capture.ErrSourceNotFound
			}
			return nil
		},
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, _ bool) ([]byte, error) {
			return checkerboard, nil
		},
		IsLocked: func() bool { return false },
	})
	exclSt := exclMgr.Enable(context.Background())
	if exclSt.State != "off" || !exclSt.Supported {
		t.Fatalf("expected transient exclude error to revert to retryable off, got %+v", exclSt)
	}

	// 3. True 4x4 checkerboard_control_mismatch still latches 'unsupported' + supported=false.
	mismatchMgr := NewManager(ManagerOptions{
		Supported:   &supportedTrue,
		SettleDelay: 5 * time.Millisecond,
		BuildCmd:    makeFakePrivacyBuildCmd("stay"),
		SetExcluded: func(_ []uint32) error { return nil },
		ProbePatch: func(_ uint32, _ capture.CGRect, _, _ int, _ bool) ([]byte, error) {
			return solidGreen, nil // 0/16 on control pass!
		},
		IsLocked: func() bool { return false },
	})
	misSt := mismatchMgr.Enable(context.Background())
	if misSt.State != "unsupported" || misSt.Supported {
		t.Fatalf("expected real checkerboard_control_mismatch to latch unsupported, got %+v", misSt)
	}
}
