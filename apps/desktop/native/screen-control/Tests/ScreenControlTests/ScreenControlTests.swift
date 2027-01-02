import AppKit
import CoreGraphics
import Foundation
import XCTest
@testable import ScreenControlCore

private final class MockControlBackend: ControlBackend {
    var pointerCalls: [(PointerAction, Double, Double, UInt32?, UInt32?, Bool)] = []
    var scrollCalls: [(Double, Double, Double?, Double?, UInt32?, UInt32?)] = []
    var scrollToCalls: [(Double, String?, Double?, Double?)] = []
    var keyCalls: [(String, String, [String])] = []
    var textCalls: [(String, UInt32?)] = []
    var focusedWindowIds: [UInt32] = []
    var closedWindowIds: [UInt32] = []
    var movedWindows: [(Int32?, UInt32, RectDTO)] = []
    var lockNowCount = 0
    var clipboardSnap = ClipboardSnapshot(changeCount: 7, transient: false, text: "hello-mac")
    var nextClipboardChangeCount = 8
    var locked = false
    var unlockResult = UnlockOutcomeDTO(status: .notLocked)
    var unlockEchoesSecret = false
    var windows: [WindowSummaryDTO] = [
        WindowSummaryDTO(
            id: 101,
            pid: 500,
            app: "Terminal",
            bundleId: "com.apple.Terminal",
            title: "zsh",
            bounds: RectDTO(x: 100, y: 80, width: 900, height: 600),
            displayId: 1,
            focused: true
        ),
        WindowSummaryDTO(
            id: 202,
            pid: 600,
            app: "Notes",
            bundleId: "com.apple.Notes",
            title: "Ideas",
            bounds: RectDTO(x: 200, y: 120, width: 800, height: 500),
            displayId: 1,
            focused: false
        ),
    ]

    func pointer(action: PointerAction, fx: Double, fy: Double, displayId: UInt32?, windowId: UInt32?, fresh: Bool) throws {
        pointerCalls.append((action, fx, fy, displayId, windowId, fresh))
    }

    func scroll(dx: Double, dy: Double, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws {
        scrollCalls.append((dx, dy, fx, fy, displayId, windowId))
    }

    func scrollTo(value: Double, axis: String?, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws -> ScrollInfoDTO? {
        scrollToCalls.append((value, axis, fx, fy))
        return ScrollInfoDTO(value: CoordinateMapper.clampUnit(value), visible: 0.25)
    }

    func key(rawKey: String, action: String, modifiers: [String]) throws {
        _ = try KeyParser.parse(key: rawKey, modifiers: modifiers)
        keyCalls.append((rawKey, action, modifiers))
    }

    func text(_ input: String, windowId: UInt32?) throws {
        textCalls.append((input, windowId))
    }

    func windowsList() -> [WindowSummaryDTO] {
        windows
    }

    func focusWindow(_ windowId: UInt32) throws -> WindowSummaryDTO {
        guard let w = windows.first(where: { $0.id == windowId }) else {
            throw ScreenControlError.notFound("window_not_found")
        }
        focusedWindowIds.append(windowId)
        return w
    }

    func closeWindow(_ windowId: UInt32) throws {
        closedWindowIds.append(windowId)
    }

    func moveWindow(pid: Int32?, windowId: UInt32, bounds: RectDTO) throws {
        movedWindows.append((pid, windowId, bounds))
    }

    func focusPrevious() -> WindowSummaryDTO? {
        windows.last
    }

    func clipboardGet() -> ClipboardSnapshot {
        clipboardSnap
    }

    func clipboardSet(_ text: String) throws -> Int {
        try ClipboardFilter.validateWritePayload(text)
        clipboardSnap = ClipboardSnapshot(changeCount: nextClipboardChangeCount, transient: false, text: text)
        nextClipboardChangeCount += 1
        return clipboardSnap.changeCount
    }

    func lockStatus() -> Bool {
        locked
    }

    func lockCapture(displayId: UInt32?, maxWidth: Int, quality: Double) throws -> LockCaptureDTO {
        LockCaptureDTO(width: maxWidth, height: 720, jpegBase64: Data([0xFF, 0xD8, 0xFF, 0xD9]).base64EncodedString())
    }

    func lockNow() throws {
        lockNowCount += 1
        locked = true
    }

    func unlock(password: String) -> UnlockOutcomeDTO {
        if unlockEchoesSecret {
            return UnlockOutcomeDTO(status: .stillLocked, message: "bad_secret=\(password)")
        }
        return unlockResult
    }
}

final class ScreenControlTests: XCTestCase {
    func testVersionMetadataAndSentinelConstant() {
        XCTAssertEqual(velaSyntheticEventSentinel, 0x56454C415343524E)
        let meta = VersionMetadata()
        XCTAssertEqual(meta.platform, "darwin")
        XCTAssertFalse(meta.version.isEmpty)
        XCTAssertEqual(meta.sentinel, "0x56454c415343524e")
        XCTAssertTrue(meta.capabilities.contains("pointer"))
        XCTAssertTrue(meta.capabilities.contains("windows"))
        XCTAssertTrue(meta.capabilities.contains("clipboard"))
        XCTAssertTrue(meta.capabilities.contains("lock_screen"))
        XCTAssertTrue(meta.capabilities.contains("synthetic_sentinel"))
    }

    func testCoordinateMappingClampingAndZeroDisplayFallback() {
        let mainBounds = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let leftMonitor = CGRect(x: -1440, y: 100, width: 1440, height: 900)
        let windowBounds = CGRect(x: 200, y: 150, width: 800, height: 600)

        // Window bounds take precedence over display bounds.
        let winTarget = CoordinateMapper.resolveBounds(
            windowBounds: windowBounds,
            requestedDisplayId: 2,
            displayBoundsLookup: { _ in leftMonitor },
            mainDisplayId: 1,
            mainDisplayBounds: mainBounds
        )
        XCTAssertTrue(winTarget.isWindow)
        XCTAssertEqual(winTarget.bounds, windowBounds)
        XCTAssertEqual(CoordinateMapper.mapNormalized(fx: 0.5, fy: 0.25, into: winTarget.bounds), CGPoint(x: 600, y: 300))

        // Valid secondary monitor with negative X origin maps accurately.
        let extTarget = CoordinateMapper.resolveBounds(
            windowBounds: nil,
            requestedDisplayId: 2,
            displayBoundsLookup: { $0 == 2 ? leftMonitor : .zero },
            mainDisplayId: 1,
            mainDisplayBounds: mainBounds
        )
        XCTAssertFalse(extTarget.isWindow)
        XCTAssertEqual(extTarget.displayId, 2)
        XCTAssertEqual(CoordinateMapper.mapNormalized(fx: 0.5, fy: 0.5, into: extTarget.bounds), CGPoint(x: -720, y: 550))

        // Unplugged / removed display reporting CGRect.zero falls back to main display.
        let fallbackTarget = CoordinateMapper.resolveBounds(
            windowBounds: nil,
            requestedDisplayId: 99,
            displayBoundsLookup: { _ in .zero },
            mainDisplayId: 1,
            mainDisplayBounds: mainBounds
        )
        XCTAssertEqual(fallbackTarget.displayId, 1)
        XCTAssertEqual(fallbackTarget.bounds, mainBounds)

        // Zero-size window bounds also fall back cleanly.
        let zeroWinFallback = CoordinateMapper.resolveBounds(
            windowBounds: CGRect(x: 10, y: 10, width: 0, height: 100),
            requestedDisplayId: 2,
            displayBoundsLookup: { _ in leftMonitor },
            mainDisplayId: 1,
            mainDisplayBounds: mainBounds
        )
        XCTAssertFalse(zeroWinFallback.isWindow)
        XCTAssertEqual(zeroWinFallback.bounds, leftMonitor)

        // Clamping out-of-range and non-finite coordinates.
        XCTAssertEqual(CoordinateMapper.mapNormalized(fx: -0.5, fy: 1.8, into: mainBounds), CGPoint(x: 0, y: 1080))
        XCTAssertEqual(CoordinateMapper.mapNormalized(fx: .nan, fy: .infinity, into: mainBounds), CGPoint(x: 0, y: 0))
    }

    func testKeyParserCombosModifiersAndMediaKeys() throws {
        let p1 = try KeyParser.parse(key: "c", modifiers: ["cmd"])
        XCTAssertEqual(p1.keyCode, 0x08)
        XCTAssertEqual(p1.flags, .maskCommand)

        let p2 = try KeyParser.parse(key: "ctrl+alt+shift+fn+Escape")
        XCTAssertEqual(p2.keyCode, 0x35)
        XCTAssertEqual(p2.flags, [.maskControl, .maskAlternate, .maskShift, .maskSecondaryFn])

        let p3 = try KeyParser.parse(key: "ArrowLeft", modifiers: ["shift"])
        XCTAssertEqual(p3.keyCode, 0x7B)
        XCTAssertEqual(p3.flags, .maskShift)

        let p4 = try KeyParser.parse(key: "+", modifiers: ["cmd"])
        XCTAssertEqual(p4.keyCode, 0x18)
        XCTAssertEqual(p4.flags, [.maskCommand, .maskShift])

        XCTAssertEqual(KeyParser.mediaKeyCode(for: "soundUp"), 0)
        XCTAssertEqual(KeyParser.mediaKeyCode(for: "mute"), 7)
        XCTAssertEqual(KeyParser.mediaKeyCode(for: "play"), 16)
        XCTAssertNotNil(KeyParser.systemAppPaths(for: "missionControl"))

        XCTAssertThrowsError(try KeyParser.parse(key: ""))
        XCTAssertThrowsError(try KeyParser.parse(key: "not_a_real_key"))
        XCTAssertThrowsError(try KeyParser.parse(key: "a", modifiers: ["hyper"]))
    }

    func testClickStateTrackerEscalationFreshResetAndStaleHeldButton() {
        var tracker = ClickStateTracker()
        let pt = CGPoint(x: 300, y: 400)

        // Rapid clicks at same spot escalate 1 -> 2 -> 3 and cap at 3.
        XCTAssertEqual(tracker.registerPress(at: pt, now: 10.0, doubleClickInterval: 0.5), 1)
        XCTAssertEqual(tracker.registerPress(at: CGPoint(x: 301, y: 401), now: 10.1, doubleClickInterval: 0.5), 2)
        XCTAssertEqual(tracker.registerPress(at: pt, now: 10.2, doubleClickInterval: 0.5), 3)
        XCTAssertEqual(tracker.registerPress(at: pt, now: 10.25, doubleClickInterval: 0.5), 3)

        // `fresh: true` forces clickState back to 1 even within the double-click window.
        XCTAssertEqual(tracker.registerPress(at: pt, now: 10.3, doubleClickInterval: 0.5, fresh: true), 1)

        // Moving beyond maxDistance or exceeding double-click interval resets to 1.
        XCTAssertEqual(tracker.registerPress(at: pt, now: 10.35, doubleClickInterval: 0.5), 2)
        XCTAssertEqual(tracker.registerPress(at: CGPoint(x: 350, y: 400), now: 10.4, doubleClickInterval: 0.5), 1)
        XCTAssertEqual(tracker.registerPress(at: CGPoint(x: 350, y: 400), now: 12.0, doubleClickInterval: 0.5), 1)

        // Stale held button cleanup on dropped drag / EOF.
        tracker.updateLastPoint(CGPoint(x: 500, y: 600))
        tracker.setHeldButton(.left)
        let stale = tracker.takeStaleHeldButton()
        XCTAssertEqual(stale?.button, .left)
        XCTAssertEqual(stale?.point, CGPoint(x: 500, y: 600))
        XCTAssertNil(tracker.heldButton)
        XCTAssertNil(tracker.takeStaleHeldButton())
    }

    func testClipboardFilterBlocksTransientConcealedAndAutoGeneratedTypes() {
        XCTAssertTrue(ClipboardFilter.shouldSkip(typeIdentifiers: ["public.utf8-plain-text", "org.nspasteboard.TransientType"]))
        XCTAssertTrue(ClipboardFilter.shouldSkip(typeIdentifiers: ["org.nspasteboard.ConcealedType"]))
        XCTAssertTrue(ClipboardFilter.shouldSkip(typeIdentifiers: ["org.nspasteboard.AutoGeneratedType"]))
        XCTAssertFalse(ClipboardFilter.shouldSkip(typeIdentifiers: ["public.utf8-plain-text", "NSStringPboardType"]))
        XCTAssertFalse(ClipboardFilter.shouldSkip(typeIdentifiers: []))

        XCTAssertNoThrow(try ClipboardFilter.validateWritePayload("safe text"))
        let oversized = String(repeating: "a", count: ClipboardFilter.maxWriteBytes + 1)
        XCTAssertThrowsError(try ClipboardFilter.validateWritePayload(oversized))
    }

    func testPreviousWindowTrackerAndLockTransitions() {
        let w1 = WindowSummaryDTO(id: 1, pid: 10, app: "A", bundleId: nil, title: "A1", bounds: RectDTO(x: 0, y: 0, width: 500, height: 400), displayId: 1, focused: true)
        let w2 = WindowSummaryDTO(id: 2, pid: 20, app: "B", bundleId: nil, title: "B1", bounds: RectDTO(x: 0, y: 0, width: 500, height: 400), displayId: 1, focused: false)
        let w3 = WindowSummaryDTO(id: 3, pid: 30, app: "C", bundleId: nil, title: "C1", bounds: RectDTO(x: 0, y: 0, width: 500, height: 400), displayId: 1, focused: false)

        var tracker = PreviousWindowTracker()
        tracker.observeActive(1)
        tracker.observeActive(3)
        // Focused is 3, previous is 1 -> focus_previous returns 1 and swaps history.
        let list3Front = [
            WindowSummaryDTO(id: 3, pid: 30, app: "C", bundleId: nil, title: "C1", bounds: w3.bounds, displayId: 1, focused: true),
            WindowSummaryDTO(id: 1, pid: 10, app: "A", bundleId: nil, title: "A1", bounds: w1.bounds, displayId: 1, focused: false),
            w2,
        ]
        XCTAssertEqual(tracker.resolvePreviousTarget(from: list3Front)?.id, 1)

        // Calling again after 1 became focused switches back to 3.
        let list1Front = [w1, w3, w2]
        XCTAssertEqual(tracker.resolvePreviousTarget(from: list1Front)?.id, 3)

        // Lock transition classification.
        XCTAssertEqual(LockTransition.classify(wasLocked: false, isLocked: false), .unchanged)
        XCTAssertEqual(LockTransition.classify(wasLocked: true, isLocked: true), .unchanged)
        XCTAssertEqual(LockTransition.classify(wasLocked: false, isLocked: true), .enteredLocked)
        XCTAssertEqual(LockTransition.classify(wasLocked: true, isLocked: false), .exitedLocked)
    }

    func testBridgeRouterOperationsAndPasswordCanaryZeroLeak() throws {
        let backend = MockControlBackend()
        let router = BridgeRouter(backend: backend)

        func send(_ json: String) throws -> [String: Any] {
            let resData = router.handleLineData(Data(json.utf8))
            let obj = try JSONSerialization.jsonObject(with: resData) as? [String: Any]
            return try XCTUnwrap(obj)
        }

        // Pointer + Scroll + Key + Text
        let ptrRes = try send(#"{"id":1,"op":"pointer","action":"click","x":0.5,"y":0.5,"windowId":101,"fresh":true}"#)
        XCTAssertEqual(ptrRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.pointerCalls.count, 1)
        XCTAssertEqual(backend.pointerCalls[0].4, 101)
        XCTAssertEqual(backend.pointerCalls[0].5, true)

        let scrRes = try send(#"{"id":2,"op":"scroll","dx":0,"dy":-120,"x":0.4,"y":0.6}"#)
        XCTAssertEqual(scrRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.scrollCalls.count, 1)

        let keyRes = try send(#"{"id":3,"op":"key","key":"c","action":"press","modifiers":["cmd"]}"#)
        XCTAssertEqual(keyRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.keyCalls.count, 1)

        let txtRes = try send(#"{"id":4,"op":"text","text":"你好Vela"}"#)
        XCTAssertEqual(txtRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.textCalls.first?.0, "你好Vela")

        // Windows list + focus + close
        let winRes = try send(#"{"id":5,"op":"windows_list"}"#)
        XCTAssertEqual(winRes["ok"] as? Bool, true)
        let winData = try XCTUnwrap(winRes["data"] as? [String: Any])
        let winArr = try XCTUnwrap(winData["windows"] as? [[String: Any]])
        XCTAssertEqual(winArr.count, 2)

        _ = try send(#"{"id":6,"op":"focus_window","windowId":202}"#)
        XCTAssertEqual(backend.focusedWindowIds, [202])
        _ = try send(#"{"id":7,"op":"close_window","windowId":202}"#)
        XCTAssertEqual(backend.closedWindowIds, [202])

        let moveOk = try send(#"{"id":71,"op":"move_window","pid":500,"windowId":101,"x":40,"y":60,"width":900,"height":600}"#)
        XCTAssertEqual(moveOk["ok"] as? Bool, true)
        XCTAssertEqual(backend.movedWindows.count, 1)
        XCTAssertEqual(backend.movedWindows[0].0, 500)
        XCTAssertEqual(backend.movedWindows[0].1, 101)
        XCTAssertEqual(backend.movedWindows[0].2, RectDTO(x: 40, y: 60, width: 900, height: 600))

        let moveBad = try send(#"{"id":72,"op":"move_window","windowId":101,"x":0,"y":0,"width":0,"height":500}"#)
        XCTAssertEqual(moveBad["ok"] as? Bool, false)
        XCTAssertEqual(moveBad["error"] as? String, "invalid_move_window_args")

        // Clipboard normal vs transient suppression
        let clipNormal = try send(#"{"id":8,"op":"clipboard_get"}"#)
        let clipNormalData = try XCTUnwrap(clipNormal["data"] as? [String: Any])
        XCTAssertEqual(clipNormalData["transient"] as? Bool, false)
        XCTAssertEqual(clipNormalData["text"] as? String, "hello-mac")

        backend.clipboardSnap = ClipboardSnapshot(changeCount: 9, transient: true, text: "1Password-Secret-Leak")
        let clipTransient = try send(#"{"id":9,"op":"clipboard_get"}"#)
        let clipTransientRaw = String(data: router.handleLineData(Data(#"{"id":9,"op":"clipboard_get"}"#.utf8)), encoding: .utf8) ?? ""
        XCTAssertFalse(clipTransientRaw.contains("1Password-Secret-Leak"))
        let clipTransientData = try XCTUnwrap(clipTransient["data"] as? [String: Any])
        XCTAssertEqual(clipTransientData["transient"] as? Bool, true)
        XCTAssertNil(clipTransientData["text"])

        // Unlock password canary MUST NEVER leak in responses or malformed JSON errors.
        let canary = "VelaCanaryUnlock#2027$NoLeak!"
        backend.unlockEchoesSecret = true
        let unlockRaw = String(
            data: router.handleLineData(Data("{\"id\":10,\"op\":\"unlock\",\"password\":\"\(canary)\"}".utf8)),
            encoding: .utf8
        ) ?? ""
        XCTAssertFalse(unlockRaw.contains(canary))
        XCTAssertTrue(unlockRaw.contains("[REDACTED]"))

        let malformedRaw = String(
            data: router.handleLineData(Data("{\"id\":11,\"op\":\"unlock\",\"password\":\"\(canary)".utf8)),
            encoding: .utf8
        ) ?? ""
        XCTAssertFalse(malformedRaw.contains(canary))
        XCTAssertTrue(malformedRaw.contains("malformed_request_json"))

        // Oversize NDJSON line rejected safely without OOM.
        let oversizeResp = String(
            data: router.handleLineData(Data(repeating: 0x41, count: bridgeMaxLineBytes + 16)),
            encoding: .utf8
        ) ?? ""
        XCTAssertTrue(oversizeResp.contains("request_line_too_large"))
    }

    func testRealPasteboardNilDataConcealedTypeNeverRestoredAsPlaintext() {
        let pb = NSPasteboard.withUniqueName()
        defer { pb.releaseGlobally() }

        // Reproduce password-manager standard: declare ConcealedType with nil data + secret string.
        pb.clearContents()
        pb.declareTypes([.string, ClipboardFilter.concealedPasteboardType], owner: nil)
        pb.setString("1Password-NilData-Secret!", forType: .string)

        // Reading must detect concealed marker and suppress text.
        let concealedSnap = ClipboardManager.readSnapshotLocked(from: pb)
        XCTAssertTrue(concealedSnap.transient)
        XCTAssertNil(concealedSnap.text)

        // Snapshot for IME paste restoration MUST return nil instead of stripping ConcealedType.
        let savedSecret = ClipboardManager.snapshotItemsForRestoreLocked(from: pb)
        XCTAssertNil(savedSecret)

        // Simulate transient IME paste overwriting pb, then delayed restore:
        // must clear pb cleanly and NEVER restore plaintext password!
        pb.clearContents()
        pb.declareTypes([.string, ClipboardFilter.transientPasteboardType, ClipboardFilter.concealedPasteboardType], owner: nil)
        pb.setString("ime-text", forType: .string)
        let pastedCC = pb.changeCount
        ClipboardManager.restoreIfUnchangedLocked(pb: pb, saved: savedSecret, expectedChangeCount: pastedCC)
        XCTAssertNil(pb.string(forType: .string))

        // Contrast: normal non-transient clipboard IS snapshotted and restored losslessly.
        pb.clearContents()
        pb.setString("normal-user-clip", forType: .string)
        let normalSnap = ClipboardManager.readSnapshotLocked(from: pb)
        XCTAssertFalse(normalSnap.transient)
        XCTAssertEqual(normalSnap.text, "normal-user-clip")

        let savedNormal = ClipboardManager.snapshotItemsForRestoreLocked(from: pb)
        XCTAssertNotNil(savedNormal)
        pb.clearContents()
        pb.setString("temp-ime", forType: .string)
        let tempCC = pb.changeCount
        ClipboardManager.restoreIfUnchangedLocked(pb: pb, saved: savedNormal, expectedChangeCount: tempCC)
        XCTAssertEqual(pb.string(forType: .string), "normal-user-clip")

        // If user copied something else during the 0.8s window (changeCount differs), do NOT overwrite it.
        pb.clearContents()
        pb.setString("newer-user-copy", forType: .string)
        ClipboardManager.restoreIfUnchangedLocked(pb: pb, saved: savedNormal, expectedChangeCount: tempCC)
        XCTAssertEqual(pb.string(forType: .string), "newer-user-copy")
    }

    func testScrollDeltaInt32ClampingUTF16ChunkingLocalizedChromeAndCmdPlus() throws {
        // Scroll delta clamping must never trap on 1e20, -1e20, NaN, or infinity.
        XCTAssertEqual(CoordinateMapper.clampInt32(1e20), Int32.max)
        XCTAssertEqual(CoordinateMapper.clampInt32(-1e20), Int32.min)
        XCTAssertEqual(CoordinateMapper.clampInt32(Double(Int64.max)), Int32.max)
        XCTAssertEqual(CoordinateMapper.clampInt32(.infinity), 0)
        XCTAssertEqual(CoordinateMapper.clampInt32(-.infinity), 0)
        XCTAssertEqual(CoordinateMapper.clampInt32(.nan), 0)
        XCTAssertEqual(CoordinateMapper.clampInt32(-160.4), -160)

        // UTF-16 safe chunking keeps every chunk <= 20 code units without splitting surrogate pairs.
        let emojiRun = String(repeating: "🚀", count: 15) + "你好世界" + String(repeating: "🎉", count: 12)
        let chunks = RemoteInput.chunkUTF16Safe(emojiRun, maxUTF16Units: 20)
        XCTAssertGreaterThan(chunks.count, 1)
        for chunk in chunks {
            XCTAssertLessThanOrEqual(chunk.utf16.count, 20)
        }
        XCTAssertEqual(chunks.joined(), emojiRun)

        // Localized Chinese macOS system chrome filtered by bundleIdentifier.
        XCTAssertTrue(WindowManager.isSystemChrome(app: "控制中心", bundleId: "com.apple.controlcenter"))
        XCTAssertTrue(WindowManager.isSystemChrome(app: "程序坞", bundleId: "com.apple.dock"))
        XCTAssertFalse(WindowManager.isSystemChrome(app: "Vela", bundleId: "dev.vela.desktop"))

        // KeyParser handles trailing literal '+' combos such as "cmd++" and "cmd+shift++".
        let cmdPlus = try KeyParser.parse(key: "cmd++")
        XCTAssertEqual(cmdPlus.keyCode, 0x18)
        XCTAssertEqual(cmdPlus.flags, [.maskCommand, .maskShift])

        let cmdShiftPlus = try KeyParser.parse(key: "cmd+shift++")
        XCTAssertEqual(cmdShiftPlus.keyCode, 0x18)
        XCTAssertEqual(cmdShiftPlus.flags, [.maskCommand, .maskShift])

        // Lightweight bounds lookup for non-existent window ID returns nil and cache invalidation is safe.
        WindowManager.invalidateBoundsCache()
        XCTAssertNil(WindowManager.bounds(of: 0))
        WindowManager.invalidateBoundsCache(for: 0)
    }

    func testAppIconCacheEncodingKeyingBoundingAndByteCap() throws {
        // Cache key uses bundleId when present and falls back to pid:<pid>.
        XCTAssertEqual(AppIconCache.cacheKey(bundleId: "com.apple.Safari", pid: 42), "com.apple.Safari")
        XCTAssertEqual(AppIconCache.cacheKey(bundleId: nil, pid: 42), "pid:42")
        XCTAssertEqual(AppIconCache.cacheKey(bundleId: "", pid: 99), "pid:99")

        // Build a synthetic 64x64 solid NSImage and verify 48x48 PNG output with valid signature.
        let solid = makeTestNSImage(width: 64, height: 64, noisy: false)
        let encoded = try XCTUnwrap(AppIconCache.encodePNG(solid))
        let pngData = try XCTUnwrap(Data(base64Encoded: encoded))
        let pngMagic: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        XCTAssertTrue(pngData.starts(with: pngMagic))
        XCTAssertLessThanOrEqual(pngData.count, AppIconCache.defaultMaxPNGBytes)
        let decodedRep = try XCTUnwrap(NSBitmapImageRep(data: pngData))
        XCTAssertEqual(decodedRep.pixelsWide, AppIconCache.defaultPixelSize)
        XCTAssertEqual(decodedRep.pixelsHigh, AppIconCache.defaultPixelSize)

        // Strict byte cap skips oversized PNG icons cleanly.
        let noisy = makeTestNSImage(width: 48, height: 48, noisy: true)
        XCTAssertNil(AppIconCache.encodePNG(noisy, pixelSize: 48, maxBytes: 128))

        // Cache deduplicates repeated lookups and evicts oldest beyond maxEntries.
        let cache = AppIconCache(pixelSize: 48, maxPNGBytes: AppIconCache.defaultMaxPNGBytes, maxEntries: 2)
        var loadCount = 0
        let first = cache.icon(forKey: "com.example.one") {
            loadCount += 1
            return solid
        }
        let second = cache.icon(forKey: "com.example.one") {
            loadCount += 1
            return solid
        }
        XCTAssertEqual(first, encoded)
        XCTAssertEqual(second, encoded)
        XCTAssertEqual(loadCount, 1)
        XCTAssertEqual(cache.count, 1)

        _ = cache.icon(forKey: "com.example.two") { solid }
        _ = cache.icon(forKey: "com.example.three") { solid }
        XCTAssertEqual(cache.count, 2)

        // "com.example.one" was evicted, so requesting it invokes the loader again.
        _ = cache.icon(forKey: "com.example.one") {
            loadCount += 1
            return solid
        }
        XCTAssertEqual(loadCount, 2)

        // WindowSummaryDTO encodes "icon" when present and omits it when nil.
        let withIcon = WindowSummaryDTO(
            id: 1, pid: 10, app: "Safari", bundleId: "com.apple.Safari",
            title: "Docs", bounds: RectDTO(x: 0, y: 0, width: 800, height: 600),
            displayId: 1, focused: true, icon: encoded
        )
        let withoutIcon = WindowSummaryDTO(
            id: 2, pid: 11, app: "Notes", bundleId: "com.apple.Notes",
            title: "Memo", bounds: RectDTO(x: 0, y: 0, width: 800, height: 600),
            displayId: 1, focused: false, icon: nil
        )
        let enc = JSONEncoder()
        enc.outputFormatting = [.withoutEscapingSlashes]
        let jsonWith = try XCTUnwrap(String(data: enc.encode(withIcon), encoding: .utf8))
        let jsonWithout = try XCTUnwrap(String(data: enc.encode(withoutIcon), encoding: .utf8))
        XCTAssertTrue(jsonWith.contains("\"icon\":\"\(encoded)\""))
        XCTAssertFalse(jsonWithout.contains("\"icon\""))
        let roundTripped = try JSONDecoder().decode(WindowSummaryDTO.self, from: Data(jsonWith.utf8))
        XCTAssertEqual(roundTripped, withIcon)
    }

    private func makeTestNSImage(width: Int, height: Int, noisy: Bool) -> NSImage {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        var state: UInt32 = 0x1234_5678
        for i in stride(from: 0, to: pixels.count, by: 4) {
            if noisy {
                state = state &* 1_664_525 &+ 1_013_904_223
                pixels[i] = UInt8((state >> 24) & 0xFF)
                state = state &* 1_664_525 &+ 1_013_904_223
                pixels[i + 1] = UInt8((state >> 24) & 0xFF)
                state = state &* 1_664_525 &+ 1_013_904_223
                pixels[i + 2] = UInt8((state >> 24) & 0xFF)
                pixels[i + 3] = 255
            } else {
                pixels[i] = 32
                pixels[i + 1] = 128
                pixels[i + 2] = 220
                pixels[i + 3] = 255
            }
        }
        let data = Data(pixels)
        let provider = CGDataProvider(data: data as CFData)!
        let cg = CGImage(
            width: width,
            height: height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        )!
        return NSImage(cgImage: cg, size: NSSize(width: width, height: height))
    }
}
