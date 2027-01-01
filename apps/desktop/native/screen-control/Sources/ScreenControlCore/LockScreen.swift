import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.pwr_mgt
import ImageIO
import UniformTypeIdentifiers

public enum UnlockStatus: String, Codable, Equatable, Sendable {
    case unlocked
    case notLocked = "not_locked"
    case stillLocked = "still_locked"
    case error
}

public struct UnlockOutcomeDTO: Codable, Equatable, Sendable {
    public let status: UnlockStatus
    public let message: String?

    public init(status: UnlockStatus, message: String? = nil) {
        self.status = status
        self.message = message
    }
}

public struct LockCaptureDTO: Codable, Equatable, Sendable {
    public let width: Int
    public let height: Int
    public let jpegBase64: String

    public init(width: Int, height: Int, jpegBase64: String) {
        self.width = width
        self.height = height
        self.jpegBase64 = jpegBase64
    }
}

/// Pure lock-screen state transition classifier for unit tests and host alignment.
public enum LockTransition: Equatable, Sendable {
    case unchanged
    case enteredLocked
    case exitedLocked

    public static func classify(wasLocked: Bool, isLocked: Bool) -> LockTransition {
        if !wasLocked && isLocked { return .enteredLocked }
        if wasLocked && !isLocked { return .exitedLocked }
        return .unchanged
    }
}

/// Lock-screen detection, `CGDisplayCreateImage` fallback JPEG capture,
/// `SACLockScreenImmediate` re-lock, and zero-persistence one-shot password unlock.
///
/// Security invariants:
/// - Password is NEVER logged, written to disk, placed in argv/env, or put on NSPasteboard.
/// - All synthetic pointer/keyboard events during unlock carry `velaSyntheticEventSentinel`.
public enum LockScreen {
    private static let axTimeout: Float = 0.25

    public static var isLocked: Bool {
        guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if let b = d["CGSSessionScreenIsLocked"] as? Bool { return b }
        if let n = d["CGSSessionScreenIsLocked"] as? NSNumber { return n.boolValue }
        return false
    }

    /// Captures the display via dynamically resolved `CGDisplayCreateImage`,
    /// scales to `maxWidth`, and encodes raw JPEG bytes.
    public static func captureJPEG(
        displayId: CGDirectDisplayID?,
        maxWidth: Int = 1280,
        quality: Double = 0.72
    ) throws -> LockCaptureDTO {
        let rawId = (displayId != nil && displayId != 0) ? displayId! : CGMainDisplayID()
        let effectiveId: CGDirectDisplayID = {
            let b = CGDisplayBounds(rawId)
            return (b.width > 0 && b.height > 0) ? rawId : CGMainDisplayID()
        }()

        typealias CreateImageFn = @convention(c) (CGDirectDisplayID) -> Unmanaged<CGImage>?
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGDisplayCreateImage"),
              let full = unsafeBitCast(sym, to: CreateImageFn.self)(effectiveId)?.takeRetainedValue()
        else {
            throw ScreenControlError.internalError("lock_display_capture_failed")
        }

        let scaled = scaleImage(full, maxWidth: maxWidth)
        let clampedQuality = quality.isFinite ? min(max(quality, 0.1), 1.0) : 0.72
        let buf = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            buf as CFMutableData,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            throw ScreenControlError.internalError("jpeg_encoder_init_failed")
        }
        CGImageDestinationAddImage(
            dest,
            scaled,
            [kCGImageDestinationLossyCompressionQuality: clampedQuality] as CFDictionary
        )
        guard CGImageDestinationFinalize(dest) else {
            throw ScreenControlError.internalError("jpeg_encode_failed")
        }
        let data = buf as Data
        return LockCaptureDTO(
            width: scaled.width,
            height: scaled.height,
            jpegBase64: data.base64EncodedString()
        )
    }

    private static func scaleImage(_ full: CGImage, maxWidth: Int) -> CGImage {
        guard maxWidth > 0, full.width > maxWidth else { return full }
        let w = maxWidth
        let h = max(1, Int(Double(full.height) * Double(maxWidth) / Double(full.width)))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: w,
                  height: h,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: space,
                  bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
              )
        else { return full }
        ctx.interpolationQuality = .medium
        ctx.draw(full, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage() ?? full
    }

    public static func wakeDisplay() {
        var assertionId: IOPMAssertionID = 0
        if IOPMAssertionDeclareUserActivity(
            "Vela remote screen control" as CFString,
            kIOPMUserActiveLocal,
            &assertionId
        ) == kIOReturnSuccess {
            DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
                IOPMAssertionRelease(assertionId)
            }
        }
    }

    private typealias SACLockScreenImmediateFn = @convention(c) () -> Int32

    private static let cachedSACLockScreenImmediate: SACLockScreenImmediateFn? = {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_NOW),
              let sym = dlsym(handle, "SACLockScreenImmediate")
        else { return nil }
        return unsafeBitCast(sym, to: SACLockScreenImmediateFn.self)
    }()

    /// Locks the active macOS session immediately via `SACLockScreenImmediate`.
    public static func lockNow() throws {
        guard let fn = cachedSACLockScreenImmediate else {
            throw ScreenControlError.unsupported("sac_lock_screen_unavailable")
        }
        _ = fn()
    }

    /// One-shot remote unlock: wakes display, raises macOS 26 idle lock prompt,
    /// locates loginwindow's secure field with 0.25s AX timeout, clears and types
    /// password via key-by-key CGEvent (never pasteboard), submits Return, and polls `isLocked`.
    public static func unlock(password: String) -> UnlockOutcomeDTO {
        guard isLocked else {
            return UnlockOutcomeDTO(status: .notLocked)
        }
        guard !password.isEmpty else {
            return UnlockOutcomeDTO(status: .error, message: "empty_password")
        }
        guard AXIsProcessTrusted() else {
            return UnlockOutcomeDTO(status: .error, message: "accessibility_permission_required")
        }

        wakeDisplay()
        var field = findLoginWindowPasswordField()
        if field == nil {
            let deadline = ProcessInfo.processInfo.systemUptime + 7.0
            var lastWakeNudge: TimeInterval = 0
            var lastPromptClick: TimeInterval = 0
            while ProcessInfo.processInfo.systemUptime < deadline {
                if !isLocked { return UnlockOutcomeDTO(status: .unlocked) }
                let now = ProcessInfo.processInfo.systemUptime
                if CGDisplayIsAsleep(CGMainDisplayID()) != 0 {
                    if now - lastWakeNudge >= 0.8 {
                        wakeDisplay()
                        tapShiftSynthetic()
                        lastWakeNudge = now
                    }
                } else if now - lastPromptClick >= 1.2 {
                    raisePasswordPromptSynthetic()
                    lastPromptClick = now
                }
                Thread.sleep(forTimeInterval: 0.08)
                field = findLoginWindowPasswordField()
                if field != nil { break }
            }
        }
        guard isLocked else {
            return UnlockOutcomeDTO(status: .unlocked)
        }

        if let field {
            ensureFocused(field)
            Thread.sleep(forTimeInterval: 0.06)
        } else {
            raisePasswordPromptSynthetic()
            Thread.sleep(forTimeInterval: 0.15)
        }

        clearFieldSynthetic()
        do {
            try RemoteInput.typePasswordSecurely(password)
        } catch {
            return UnlockOutcomeDTO(status: .error, message: "password_input_failed")
        }

        if let field, characterCount(field) == 0 {
            Thread.sleep(forTimeInterval: 0.08)
            if characterCount(field) == 0 {
                focusFieldByClick(field)
                clearFieldSynthetic()
                do {
                    try RemoteInput.typePasswordSecurely(password)
                } catch {
                    return UnlockOutcomeDTO(status: .error, message: "password_input_failed")
                }
            }
        }

        Thread.sleep(forTimeInterval: 0.06)
        pressReturnSynthetic()

        for i in 0..<160 {
            Thread.sleep(forTimeInterval: 0.05)
            if !isLocked { return UnlockOutcomeDTO(status: .unlocked) }
            if (i == 20 || i == 50), let field, (characterCount(field) ?? 0) > 0 {
                pressReturnSynthetic()
            }
        }

        if field == nil {
            return UnlockOutcomeDTO(status: .error, message: "password_field_not_ready")
        }
        return UnlockOutcomeDTO(status: .stillLocked)
    }

    // MARK: - Synthetic Lock-Screen Helpers (all stamped with velaSyntheticEventSentinel)

    private static func raisePasswordPromptSynthetic() {
        let b = CGDisplayBounds(CGMainDisplayID())
        let p = CGPoint(x: b.midX, y: b.minY + b.height * 0.55)
        directClickSynthetic(at: p)
    }

    private static func directClickSynthetic(at p: CGPoint) {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return }
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left) {
            move.flags = []
            RemoteInput.postSyntheticEvent(move)
        }
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left) {
            down.flags = []
            RemoteInput.postSyntheticEvent(down)
        }
        Thread.sleep(forTimeInterval: 0.015)
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left) {
            up.flags = []
            RemoteInput.postSyntheticEvent(up)
        }
    }

    private static func tapShiftSynthetic() {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return }
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0x38, keyDown: true) {
            down.type = .flagsChanged
            down.flags = .maskShift
            RemoteInput.postSyntheticEvent(down)
        }
        if let up = CGEvent(keyboardEventSource: src, virtualKey: 0x38, keyDown: false) {
            up.type = .flagsChanged
            up.flags = []
            RemoteInput.postSyntheticEvent(up)
        }
    }

    private static func clearFieldSynthetic() {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return }
        for down in [true, false] {
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0x00, keyDown: down) {
                ev.flags = .maskCommand
                RemoteInput.postSyntheticEvent(ev)
            }
        }
        for down in [true, false] {
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0x33, keyDown: down) {
                ev.flags = []
                RemoteInput.postSyntheticEvent(ev)
            }
        }
        Thread.sleep(forTimeInterval: 0.05)
    }

    private static func pressReturnSynthetic() {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return }
        for down in [true, false] {
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0x24, keyDown: down) {
                ev.flags = []
                RemoteInput.postSyntheticEvent(ev)
            }
        }
    }

    private static func isFocused(_ el: AXUIElement) -> Bool {
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXFocusedAttribute as CFString, &focused) == .success else {
            return false
        }
        return (focused as? Bool) == true || (focused as? NSNumber)?.boolValue == true
    }

    private static func ensureFocused(_ field: AXUIElement) {
        if isFocused(field) { return }
        AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        Thread.sleep(forTimeInterval: 0.04)
        if !isFocused(field) {
            focusFieldByClick(field)
        }
    }

    private static func focusFieldByClick(_ field: AXUIElement) {
        if let center = elementCenter(field) {
            directClickSynthetic(at: center)
            Thread.sleep(forTimeInterval: 0.08)
        }
        AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        Thread.sleep(forTimeInterval: 0.04)
    }

    private static func elementCenter(_ el: AXUIElement) -> CGPoint? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let pVal = posRef, CFGetTypeID(pVal) == AXValueGetTypeID(),
              let sVal = sizeRef, CFGetTypeID(sVal) == AXValueGetTypeID()
        else { return nil }
        var pos = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pos),
              AXValueGetValue(sVal as! AXValue, .cgSize, &size),
              size.width > 1, size.height > 1
        else { return nil }
        return CGPoint(x: pos.x + size.width / 2, y: pos.y + size.height / 2)
    }

    private static func characterCount(_ field: AXUIElement) -> Int? {
        var n: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXNumberOfCharactersAttribute as CFString, &n) == .success else {
            return nil
        }
        return (n as? NSNumber)?.intValue
    }

    private static func findLoginWindowPasswordField() -> AXUIElement? {
        guard let app = NSWorkspace.shared.runningApplications.first(where: {
            $0.bundleIdentifier == "com.apple.loginwindow"
        }) else {
            return nil
        }
        let appEl = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(appEl, axTimeout)

        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef,
           CFGetTypeID(focused) == AXUIElementGetTypeID() {
            let el = focused as! AXUIElement
            AXUIElementSetMessagingTimeout(el, axTimeout)
            if isSecureField(el) { return el }
        }

        let deadline = ProcessInfo.processInfo.systemUptime + 0.4
        return findSecureFieldRecursive(appEl, depth: 0, deadline: deadline)
    }

    private static func isSecureField(_ el: AXUIElement) -> Bool {
        var sub: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &sub)
        return (sub as? String) == (kAXSecureTextFieldSubrole as String)
    }

    private static func findSecureFieldRecursive(
        _ el: AXUIElement,
        depth: Int,
        deadline: TimeInterval
    ) -> AXUIElement? {
        if depth > 10 || ProcessInfo.processInfo.systemUptime >= deadline { return nil }
        AXUIElementSetMessagingTimeout(el, axTimeout)
        if isSecureField(el) { return el }
        var kids: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &kids)
        for child in (kids as? [AXUIElement]) ?? [] {
            if let found = findSecureFieldRecursive(child, depth: depth + 1, deadline: deadline) {
                return found
            }
        }
        return nil
    }
}
