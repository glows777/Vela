import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

public struct ScrollInfoDTO: Codable, Equatable, Sendable {
    public let value: Double
    public let visible: Double?

    public init(value: Double, visible: Double?) {
        self.value = value
        self.visible = visible
    }
}

/// Human-only HID pointer, scroll, keyboard, and IME text injection.
///
/// Security & safety invariants:
/// - Every `CGEvent` posted goes through `postSyntheticEvent(_:)` which stamps
///   `kCGEventSourceUserData = velaSyntheticEventSentinel` (`0x56454C415343524E`).
/// - Explicit modifier flags on every event (never inherits stale session modifiers).
/// - Password / lock-screen text ALWAYS uses physical `CGEvent` keystrokes (never pasteboard).
/// - IME bypass paste tags items with `TransientType` + `ConcealedType` and restores
///   the original pasteboard after 0.8s if unchanged (`changeCount`).
public enum RemoteInput {
    private static let lock = NSLock()
    private static var tracker = ClickStateTracker()

    private static var savedClipboard: [[NSPasteboard.PasteboardType: Data]]?
    private static var pastedChangeCount = 0
    private static var pasteGeneration: UInt64 = 0
    private static var restoreWork: DispatchWorkItem?

    private static let modifierKeys: [(flag: CGEventFlags, keyCode: CGKeyCode)] = [
        (.maskCommand, 0x37),
        (.maskControl, 0x3B),
        (.maskAlternate, 0x3A),
        (.maskShift, 0x38),
    ]

    /// Central event posting funnel guaranteeing 100% synthetic sentinel tagging.
    public static func postSyntheticEvent(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: velaSyntheticEventSentinel)
        event.post(tap: .cghidEventTap)
    }

    public static func resolveTargetPoint(
        fx: Double, fy: Double, displayId: UInt32?, windowId: UInt32?
    ) -> (point: CGPoint, window: WindowSummaryDTO?) {
        let win = (windowId != nil && windowId != 0) ? WindowManager.find(windowId!) : nil
        return (mapPoint(fx: fx, fy: fy, displayId: displayId, windowBounds: win?.bounds.cgRect), win)
    }

    private static func mapPoint(fx: Double, fy: Double, displayId: UInt32?, windowBounds: CGRect?) -> CGPoint {
        let mainId = CGMainDisplayID()
        let target = CoordinateMapper.resolveBounds(
            windowBounds: windowBounds, requestedDisplayId: displayId,
            displayBoundsLookup: { CGDisplayBounds($0) },
            mainDisplayId: mainId, mainDisplayBounds: CGDisplayBounds(mainId)
        )
        return CoordinateMapper.mapNormalized(fx: fx, fy: fy, into: target.bounds)
    }

    // MARK: - Pointer

    public static func pointer(
        action: PointerAction,
        fx: Double,
        fy: Double,
        displayId: UInt32? = nil,
        windowId: UInt32? = nil,
        fresh: Bool = false
    ) throws {
        let (p, win): (CGPoint, WindowSummaryDTO?) = action == .move
            ? (mapPoint(fx: fx, fy: fy, displayId: displayId, windowBounds: windowId.flatMap { $0 != 0 ? WindowManager.bounds(of: $0) : nil }), nil)
            : resolveTargetPoint(fx: fx, fy: fy, displayId: displayId, windowId: windowId)
        let button: MouseButton = switch action {
        case .right: .right
        case .middle: .middle
        default: .left
        }

        lock.lock()
        defer { lock.unlock() }

        guard let src = CGEventSource(stateID: .combinedSessionState) else {
            throw ScreenControlError.internalError("cgevent_source_creation_failed")
        }

        if action != .move && action != .up {
            if let win {
                WindowManager.ensureFront(windowId: win.id, pid: win.pid, at: p)
            } else {
                activateUnder(p)
            }
        }

        let now = ProcessInfo.processInfo.systemUptime
        let dblInterval = NSEvent.doubleClickInterval

        switch action {
        case .move:
            try moveLocked(src, to: p)
        case .down:
            releaseStaleHeldButtonLocked(src)
            try moveLocked(src, to: p)
            let clicks = tracker.registerPress(at: p, now: now, doubleClickInterval: dblInterval, fresh: fresh)
            try pressLocked(src, button, at: p, clicks: clicks)
            tracker.setHeldButton(button)
        case .up:
            let b = tracker.heldButton ?? button
            try moveLocked(src, to: p)
            try releaseLocked(src, b, at: p, clicks: tracker.clickState)
            tracker.setHeldButton(nil)
        case .click:
            releaseStaleHeldButtonLocked(src)
            try moveLocked(src, to: p)
            let clicks = tracker.registerPress(at: p, now: now, doubleClickInterval: dblInterval, fresh: fresh)
            try pressLocked(src, button, at: p, clicks: clicks)
            try releaseLocked(src, button, at: p, clicks: clicks)
        case .double:
            releaseStaleHeldButtonLocked(src)
            try moveLocked(src, to: p)
            try pressLocked(src, .left, at: p, clicks: 1)
            try releaseLocked(src, .left, at: p, clicks: 1)
            usleep(30_000)
            try pressLocked(src, .left, at: p, clicks: 2)
            try releaseLocked(src, .left, at: p, clicks: 2)
            tracker.recordDoubleClick(at: p, now: now)
        case .right:
            releaseStaleHeldButtonLocked(src)
            try moveLocked(src, to: p)
            try pressLocked(src, .right, at: p, clicks: 1)
            try releaseLocked(src, .right, at: p, clicks: 1)
        case .middle:
            releaseStaleHeldButtonLocked(src)
            try moveLocked(src, to: p)
            try pressLocked(src, .middle, at: p, clicks: 1)
            try releaseLocked(src, .middle, at: p, clicks: 1)
        }
    }

    /// Releases any currently held mouse button on bridge EOF / shutdown so the
    /// Mac is never left with a stuck mouse press.
    public static func releaseHeldButtonIfNeeded() {
        lock.lock()
        defer { lock.unlock() }
        guard let src = CGEventSource(stateID: .combinedSessionState) else { return }
        releaseStaleHeldButtonLocked(src)
    }

    private static func activateUnder(_ p: CGPoint) {
        let me = ProcessInfo.processInfo.processIdentifier
        guard let w = WindowManager.topWindow(at: p, skipping: me), w.layer == 0 else { return }
        guard let front = ProcessFocus.frontProcessPid(), front != w.pid else { return }
        guard ProcessFocus.restoreFrontProcess(pid: w.pid) else { return }
        let deadline = ProcessInfo.processInfo.systemUptime + 0.3
        while ProcessFocus.frontProcessPid() != w.pid && ProcessInfo.processInfo.systemUptime < deadline {
            usleep(5_000)
        }
        if !WindowManager.isWindowVisibleAtPoint(windowId: w.id, point: p), AXIsProcessTrusted() {
            _ = ProcessFocus.raiseAXWindow(pid: w.pid, windowId: w.id, timeout: 0.5)
            usleep(40_000)
        }
        usleep(30_000)
    }

    private static func releaseStaleHeldButtonLocked(_ src: CGEventSource) {
        guard let stale = tracker.takeStaleHeldButton() else { return }
        try? releaseLocked(src, stale.button, at: stale.point, clicks: stale.clicks)
    }

    private static func moveLocked(_ src: CGEventSource, to p: CGPoint) throws {
        let type: CGEventType = tracker.heldButton?.draggedType ?? .mouseMoved
        let btn = tracker.heldButton ?? .left
        guard let ev = CGEvent(
            mouseEventSource: src,
            mouseType: type,
            mouseCursorPosition: p,
            mouseButton: btn.cgButton
        ) else {
            throw ScreenControlError.internalError("cgevent_mouse_move_failed")
        }
        ev.flags = []
        if let held = tracker.heldButton {
            ev.setIntegerValueField(.mouseEventButtonNumber, value: held.fieldValue)
            ev.setIntegerValueField(.mouseEventClickState, value: Int64(tracker.clickState))
        }
        postSyntheticEvent(ev)
        tracker.updateLastPoint(p)
    }

    private static func pressLocked(_ src: CGEventSource, _ b: MouseButton, at p: CGPoint, clicks: Int) throws {
        guard let ev = CGEvent(
            mouseEventSource: src,
            mouseType: b.downType,
            mouseCursorPosition: p,
            mouseButton: b.cgButton
        ) else {
            throw ScreenControlError.internalError("cgevent_mouse_down_failed")
        }
        ev.flags = []
        ev.setIntegerValueField(.mouseEventButtonNumber, value: b.fieldValue)
        ev.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        postSyntheticEvent(ev)
    }

    private static func releaseLocked(_ src: CGEventSource, _ b: MouseButton, at p: CGPoint, clicks: Int) throws {
        guard let ev = CGEvent(
            mouseEventSource: src,
            mouseType: b.upType,
            mouseCursorPosition: p,
            mouseButton: b.cgButton
        ) else {
            throw ScreenControlError.internalError("cgevent_mouse_up_failed")
        }
        ev.flags = []
        ev.setIntegerValueField(.mouseEventButtonNumber, value: b.fieldValue)
        ev.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        postSyntheticEvent(ev)
    }

    // MARK: - Scroll & AX Scroll-To

    public static func scroll(
        dx: Double,
        dy: Double,
        fx: Double? = nil,
        fy: Double? = nil,
        displayId: UInt32? = nil,
        windowId: UInt32? = nil
    ) throws {
        let p = resolveOptionalPoint(fx: fx, fy: fy, displayId: displayId, windowId: windowId)
        lock.lock()
        defer { lock.unlock() }
        try scrollLocked(at: p, dx: dx, dy: dy)
    }

    private static func scrollLocked(at p: CGPoint, dx: Double, dy: Double) throws {
        guard let src = CGEventSource(stateID: .combinedSessionState) else {
            throw ScreenControlError.internalError("cgevent_source_creation_failed")
        }
        if tracker.heldButton == nil,
           abs(p.x - tracker.lastPoint.x) > 1 || abs(p.y - tracker.lastPoint.y) > 1 {
            try moveLocked(src, to: p)
        }
        let clampedY = CoordinateMapper.clampInt32(dy)
        let clampedX = CoordinateMapper.clampInt32(dx)
        guard let ev = CGEvent(
            scrollWheelEvent2Source: src,
            units: .pixel,
            wheelCount: 2,
            wheel1: clampedY,
            wheel2: clampedX,
            wheel3: 0
        ) else {
            throw ScreenControlError.internalError("cgevent_scroll_failed")
        }
        ev.location = p
        ev.flags = []
        ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        postSyntheticEvent(ev)
    }

    /// Jumps an Accessibility scroll bar (`kAXScrollBarRole`) at the pointer location
    /// to normalized `value` (`0...1`), falling back to wheel events if non-settable.
    public static func scrollTo(
        value rawTarget: Double,
        axis: String? = nil,
        fx: Double? = nil,
        fy: Double? = nil,
        displayId: UInt32? = nil,
        windowId: UInt32? = nil
    ) throws -> ScrollInfoDTO? {
        let target = CoordinateMapper.clampUnit(rawTarget)
        let horizontal = (axis?.lowercased() == "horizontal")
        let p = resolveOptionalPoint(fx: fx, fy: fy, displayId: displayId, windowId: windowId)

        guard AXIsProcessTrusted() else { return nil }
        guard let (bar, area) = findScrollBar(at: p, horizontal: horizontal),
              let now = readScrollInfo(bar: bar, area: area, horizontal: horizontal)
        else { return nil }

        if abs(now.value - target) < 0.0005 { return now }

        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(bar, kAXValueAttribute as CFString, &settable) == .success,
           settable.boolValue,
           AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: target)) == .success,
           let after = readScrollInfo(bar: bar, area: area, horizontal: horizontal),
           abs(after.value - target) < 0.02 {
            return after
        }

        if let range = scrollRange(area: area, visible: now.visible, horizontal: horizontal), range > 0 {
            let px = (target - now.value) * range
            guard px.isFinite else { return now }
            lock.lock()
            defer { lock.unlock() }
            if horizontal {
                try scrollLocked(at: p, dx: -px, dy: 0)
            } else {
                try scrollLocked(at: p, dx: 0, dy: -px)
            }
            return readScrollInfo(bar: bar, area: area, horizontal: horizontal)
        }
        return now
    }

    private static func resolveOptionalPoint(
        fx: Double?,
        fy: Double?,
        displayId: UInt32?,
        windowId: UInt32?
    ) -> CGPoint {
        if let fx, let fy {
            return resolveTargetPoint(fx: fx, fy: fy, displayId: displayId, windowId: windowId).point
        }
        lock.lock()
        let last = tracker.lastPoint
        lock.unlock()
        if last != .zero { return last }
        return resolveTargetPoint(fx: 0.5, fy: 0.5, displayId: displayId, windowId: windowId).point
    }

    // MARK: - Keyboard & Text

    public static var isPasswordEntryActive: Bool {
        if LockScreen.isLocked { return true }
        guard IsSecureEventInputEnabled() else { return false }
        // Fail closed when Secure Event Input is active and Accessibility cannot
        // positively confirm a non-secure focused element (never fall back to clipboard paste).
        guard AXIsProcessTrusted() else { return true }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.2)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused,
              CFGetTypeID(focused) == AXUIElementGetTypeID()
        else { return true }
        let focusedEl = focused as! AXUIElement
        AXUIElementSetMessagingTimeout(focusedEl, 0.2)
        var sub: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(focusedEl, kAXSubroleAttribute as CFString, &sub)
        if err == .success {
            return (sub as? String) == (kAXSecureTextFieldSubrole as String)
        }
        // Attribute unsupported / noValue means normal non-secure element; IPC/timeout errors fail closed.
        if err == .attributeUnsupported || err == .noValue {
            return false
        }
        return true
    }

    /// Splits text into chunks of at most `maxUTF16Units` UTF-16 code units
    /// without splitting surrogate pairs (required by CGEventKeyboardSetUnicodeString's
    /// 20-UniChar limit).
    public static func chunkUTF16Safe(_ text: String, maxUTF16Units: Int = 20) -> [String] {
        guard !text.isEmpty, maxUTF16Units >= 2 else { return text.isEmpty ? [] : [text] }
        var chunks: [String] = []
        var current = String.UnicodeScalarView()
        var currentUnits = 0
        for scalar in text.unicodeScalars {
            let units = scalar.utf16.count
            if currentUnits > 0 && currentUnits + units > maxUTF16Units {
                chunks.append(String(current))
                current = String.UnicodeScalarView()
                currentUnits = 0
            }
            current.append(scalar)
            currentUnits += units
        }
        if !current.isEmpty {
            chunks.append(String(current))
        }
        return chunks
    }

    public static func key(
        rawKey: String,
        action: String = "press",
        modifiers: [String] = []
    ) throws {
        if action == "press", modifiers.isEmpty {
            if let mediaCode = KeyParser.mediaKeyCode(for: rawKey) {
                lock.lock()
                defer { lock.unlock() }
                postMediaKey(mediaCode)
                return
            }
            if let paths = KeyParser.systemAppPaths(for: rawKey) {
                guard let path = paths.first(where: { FileManager.default.fileExists(atPath: $0) }) else {
                    throw ScreenControlError.unsupported("system_app_unavailable")
                }
                NSWorkspace.shared.openApplication(
                    at: URL(fileURLWithPath: path),
                    configuration: NSWorkspace.OpenConfiguration()
                )
                return
            }
        }

        let parsed = try KeyParser.parse(key: rawKey, modifiers: modifiers)

        if action == "down" || action == "up" {
            lock.lock()
            defer { lock.unlock() }
            guard let src = CGEventSource(stateID: .hidSystemState),
                  let ev = CGEvent(keyboardEventSource: src, virtualKey: parsed.keyCode, keyDown: action == "down")
            else {
                throw ScreenControlError.internalError("cgevent_key_phase_failed")
            }
            ev.flags = parsed.flags
            postSyntheticEvent(ev)
            return
        }

        guard action == "press" else {
            throw ScreenControlError.invalidArgument("unsupported key action \"\(action)\"")
        }

        lock.lock()
        defer { lock.unlock() }

        if isPasswordEntryActive {
            guard let src = CGEventSource(stateID: .hidSystemState) else {
                throw ScreenControlError.internalError("cgevent_source_creation_failed")
            }
            let ch = parsed.flags.isDisjoint(with: [.maskCommand, .maskControl])
                ? KeyboardLayoutTranslator.character(for: parsed.keyCode, flags: parsed.flags)
                : nil
            try pressWithPhysicalModifiersLocked(parsed.keyCode, holding: parsed.flags, character: ch, src: src)
            return
        }

        guard let src = CGEventSource(stateID: .combinedSessionState),
              let down = CGEvent(keyboardEventSource: src, virtualKey: parsed.keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: parsed.keyCode, keyDown: false)
        else {
            throw ScreenControlError.internalError("cgevent_key_failed")
        }

        // Always set flags explicitly so residual modifiers never leak across keystrokes.
        down.flags = parsed.flags
        up.flags = parsed.flags

        if parsed.flags.isDisjoint(with: [.maskCommand, .maskControl]),
           let ch = KeyboardLayoutTranslator.character(for: parsed.keyCode, flags: parsed.flags),
           ch.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F && !(0xF700...0xF8FF).contains($0.value) }) {
            setUnicodeCharacters(ch, on: down, up)
        }

        postSyntheticEvent(down)
        postSyntheticEvent(up)
    }

    public static func text(_ input: String, windowId: UInt32? = nil) throws {
        guard !input.isEmpty else { return }

        if let windowId, windowId != 0, !LockScreen.isLocked,
           let win = WindowManager.find(windowId) {
            WindowManager.ensureFrontmostApp(windowId: win.id, pid: win.pid)
        }

        lock.lock()
        defer { lock.unlock() }

        // Secure password field / lock screen: strictly key-by-key HID, NEVER pasteboard.
        if isPasswordEntryActive {
            try typeSecurelyLocked(input)
            return
        }

        guard let src = CGEventSource(stateID: .combinedSessionState) else {
            throw ScreenControlError.internalError("cgevent_source_creation_failed")
        }

        // Active IME (Pinyin/Kana/Rime): bypass double composition via transient clipboard + 0.8s restore.
        if KeyboardLayoutTranslator.inputMethodActive() {
            try transientPasteLocked(input, src: src)
            return
        }

        if let presses = try? KeyboardLayoutTranslator.keyPresses(for: input) {
            for (press, character) in zip(presses, input) {
                guard let down = CGEvent(keyboardEventSource: src, virtualKey: press.keyCode, keyDown: true),
                      let up = CGEvent(keyboardEventSource: src, virtualKey: press.keyCode, keyDown: false)
                else {
                    throw ScreenControlError.internalError("cgevent_text_failed")
                }
                down.flags = press.flags
                up.flags = press.flags
                setUnicodeCharacters(String(character), on: down, up)
                postSyntheticEvent(down)
                postSyntheticEvent(up)
                usleep(3_000)
            }
            return
        }

        // Non-layout characters (CJK, emoji): chunk unicode payload events
        // within CGEvent's 20-UniChar (UTF-16 code unit) limit without splitting surrogate pairs.
        for chunk in chunkUTF16Safe(input, maxUTF16Units: 20) {
            guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
            else {
                throw ScreenControlError.internalError("cgevent_unicode_failed")
            }
            down.flags = []
            up.flags = []
            setUnicodeCharacters(chunk, on: down, up)
            postSyntheticEvent(down)
            postSyntheticEvent(up)
        }
    }

    /// Key-by-key HID typing for lock-screen / secure password fields (never touches pasteboard).
    public static func typePasswordSecurely(_ password: String) throws {
        lock.lock()
        defer { lock.unlock() }
        try typeSecurelyLocked(password)
    }

    private static func typeSecurelyLocked(_ text: String) throws {
        guard let src = CGEventSource(stateID: .hidSystemState) else {
            throw ScreenControlError.internalError("cgevent_source_creation_failed")
        }
        let mapped = KeyboardLayoutTranslator.optionalKeyPresses(for: text)
        for (character, pressOpt) in zip(text, mapped) {
            let s = String(character)
            if let p = pressOpt {
                let printable = character.unicodeScalars.first.map { $0.value >= 0x20 && $0.value != 0x7F } ?? false
                try pressWithPhysicalModifiersLocked(p.keyCode, holding: p.flags, character: printable ? s : nil, src: src)
            } else {
                guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
                else {
                    throw ScreenControlError.internalError("cgevent_unicode_failed")
                }
                down.flags = []
                up.flags = []
                setUnicodeCharacters(s, on: down, up)
                postSyntheticEvent(down)
                postSyntheticEvent(up)
            }
            usleep(12_000)
        }
    }

    private static func pressWithPhysicalModifiersLocked(
        _ keyCode: CGKeyCode,
        holding flags: CGEventFlags,
        character: String?,
        src: CGEventSource
    ) throws {
        let mods = modifierKeys.filter { flags.contains($0.flag) }
        var held: CGEventFlags = []
        for m in mods {
            held.insert(m.flag)
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: m.keyCode, keyDown: true) {
                ev.type = .flagsChanged
                ev.flags = held
                postSyntheticEvent(ev)
            }
        }
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
        else {
            throw ScreenControlError.internalError("cgevent_key_failed")
        }
        down.flags = held
        up.flags = held
        if let character {
            setUnicodeCharacters(character, on: down, up)
        }
        postSyntheticEvent(down)
        postSyntheticEvent(up)
        for m in mods.reversed() {
            held.remove(m.flag)
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: m.keyCode, keyDown: false) {
                ev.type = .flagsChanged
                ev.flags = held
                postSyntheticEvent(ev)
            }
        }
    }

    private static func transientPasteLocked(_ text: String, src: CGEventSource) throws {
        let pb = NSPasteboard.general
        let myGen: UInt64

        // Coordinate all NSPasteboard.general access under ClipboardManager.pasteboardLock.
        ClipboardManager.pasteboardLock.lock()
        restoreWork?.cancel()
        restoreWork = nil
        if pb.changeCount != pastedChangeCount {
            // Never snapshot concealed/transient/auto-generated pasteboards (e.g. password managers);
            // snapshotItemsForRestoreLocked returns nil so secrets are never stripped and restored.
            savedClipboard = ClipboardManager.snapshotItemsForRestoreLocked(from: pb)
        }
        pb.clearContents()
        pb.declareTypes(
            [.string, ClipboardFilter.transientPasteboardType, ClipboardFilter.concealedPasteboardType],
            owner: nil
        )
        pb.setString(text, forType: .string)
        pb.setData(Data(), forType: ClipboardFilter.transientPasteboardType)
        pb.setData(Data(), forType: ClipboardFilter.concealedPasteboardType)
        pastedChangeCount = pb.changeCount
        pasteGeneration &+= 1
        myGen = pasteGeneration
        ClipboardManager.pasteboardLock.unlock()

        guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: false)
        else {
            throw ScreenControlError.internalError("cgevent_paste_failed")
        }
        down.flags = .maskCommand
        up.flags = .maskCommand
        postSyntheticEvent(down)
        postSyntheticEvent(up)
        usleep(40_000)

        let work = DispatchWorkItem {
            ClipboardManager.pasteboardLock.lock()
            defer { ClipboardManager.pasteboardLock.unlock() }
            guard pasteGeneration == myGen else { return }
            restoreWork = nil
            let saved = savedClipboard
            savedClipboard = nil
            ClipboardManager.restoreIfUnchangedLocked(
                pb: pb,
                saved: saved,
                expectedChangeCount: pastedChangeCount
            )
        }
        ClipboardManager.pasteboardLock.lock()
        if pasteGeneration == myGen {
            restoreWork = work
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.8, execute: work)
        }
        ClipboardManager.pasteboardLock.unlock()
    }

    private static func postMediaKey(_ code: Int) {
        for down in [true, false] {
            let state = down ? 0xA : 0xB
            guard let ev = NSEvent.otherEvent(
                with: .systemDefined,
                location: .zero,
                modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)),
                timestamp: 0,
                windowNumber: 0,
                context: nil,
                subtype: 8,
                data1: (code << 16) | (state << 8),
                data2: -1
            ),
            let cg = ev.cgEvent
            else { continue }
            postSyntheticEvent(cg)
        }
    }

    private static func setUnicodeCharacters(_ s: String, on events: CGEvent...) {
        let utf16 = Array(s.utf16)
        utf16.withUnsafeBufferPointer { buf in
            for ev in events {
                ev.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
            }
        }
    }

    // MARK: - AX Scroll Bar Helpers

    private static let axScrollTimeout: Float = 0.2

    private static func findScrollBar(at p: CGPoint, horizontal: Bool) -> (AXUIElement, AXUIElement)? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, axScrollTimeout)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(p.x), Float(p.y), &hit) == .success,
              var el = hit
        else { return nil }
        var pid: pid_t = 0
        if AXUIElementGetPid(el, &pid) == .success, pid == getpid() { return nil }
        AXUIElementSetMessagingTimeout(el, axScrollTimeout)

        let wantOrientation = (horizontal ? kAXHorizontalOrientationValue : kAXVerticalOrientationValue) as String
        let barAttr = (horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute) as String

        for _ in 0..<40 {
            let role = axString(el, kAXRoleAttribute)
            if role == (kAXScrollBarRole as String),
               axString(el, kAXOrientationAttribute) == wantOrientation,
               let area = axElement(el, kAXParentAttribute),
               let info = readScrollInfo(bar: el, area: area, horizontal: horizontal),
               (info.visible ?? 0) < 0.999 {
                return (el, area)
            }
            if role == (kAXScrollAreaRole as String),
               let bar = axElement(el, barAttr),
               let info = readScrollInfo(bar: bar, area: el, horizontal: horizontal),
               (info.visible ?? 0) < 0.999 {
                return (bar, el)
            }
            guard let parent = axElement(el, kAXParentAttribute) else { return nil }
            if axString(parent, kAXRoleAttribute) == (kAXApplicationRole as String) { return nil }
            el = parent
        }
        return nil
    }

    private static func readScrollInfo(bar: AXUIElement, area: AXUIElement, horizontal: Bool) -> ScrollInfoDTO? {
        AXUIElementSetMessagingTimeout(bar, axScrollTimeout)
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(bar, kAXValueAttribute as CFString, &raw) == .success,
              let n = raw as? NSNumber,
              n.doubleValue.isFinite
        else { return nil }
        let val = CoordinateMapper.clampUnit(n.doubleValue)
        let vis = visibleShare(bar: bar, area: area, horizontal: horizontal)
        return ScrollInfoDTO(value: val, visible: vis)
    }

    private static func visibleShare(bar: AXUIElement, area: AXUIElement, horizontal: Bool) -> Double? {
        if let barSize = axSize(bar) {
            let barLen = horizontal ? Double(barSize.width) : Double(barSize.height)
            if barLen > 0,
               let knob = axChildren(bar).first(where: { axString($0, kAXRoleAttribute) == (kAXValueIndicatorRole as String) }),
               let knobSize = axSize(knob) {
                let knobLen = horizontal ? Double(knobSize.width) : Double(knobSize.height)
                if knobLen > 0 { return min(knobLen / barLen, 1) }
            }
        }
        if let areaSize = axSize(area),
           let content = axElement(area, "AXContents") ?? axChildren(area).first(where: {
               axString($0, kAXRoleAttribute) != (kAXScrollBarRole as String)
           }),
           let contentSize = axSize(content) {
            let areaLen = horizontal ? Double(areaSize.width) : Double(areaSize.height)
            let contentLen = horizontal ? Double(contentSize.width) : Double(contentSize.height)
            if areaLen > 0, contentLen > 0 { return min(areaLen / contentLen, 1) }
        }
        return nil
    }

    private static func scrollRange(area: AXUIElement, visible: Double?, horizontal: Bool) -> Double? {
        guard let sz = axSize(area), let v = visible, v > 0, v < 1 else { return nil }
        let len = horizontal ? Double(sz.width) : Double(sz.height)
        guard len > 0 else { return nil }
        return len / v - len
    }

    private static func axString(_ el: AXUIElement, _ attr: String) -> String? {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success else { return nil }
        return v as? String
    }

    private static func axElement(_ el: AXUIElement, _ attr: String) -> AXUIElement? {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success,
              let v,
              CFGetTypeID(v) == AXUIElementGetTypeID()
        else { return nil }
        let out = v as! AXUIElement
        AXUIElementSetMessagingTimeout(out, axScrollTimeout)
        return out
    }

    private static func axChildren(_ el: AXUIElement) -> [AXUIElement] {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &v) == .success,
              let list = v as? [AnyObject]
        else { return [] }
        return list.compactMap { item in
            guard CFGetTypeID(item) == AXUIElementGetTypeID() else { return nil }
            let child = item as! AXUIElement
            AXUIElementSetMessagingTimeout(child, axScrollTimeout)
            return child
        }
    }

    private static func axSize(_ el: AXUIElement) -> CGSize? {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &v) == .success,
              let v,
              CFGetTypeID(v) == AXValueGetTypeID()
        else { return nil }
        var s = CGSize.zero
        guard AXValueGetValue(v as! AXValue, .cgSize, &s) else { return nil }
        return s
    }
}
