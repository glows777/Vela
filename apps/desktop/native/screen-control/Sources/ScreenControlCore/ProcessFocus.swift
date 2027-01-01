import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

private struct ProcessSerialNum {
    var highLongOfPSN: UInt32
    var lowLongOfPSN: UInt32
}

@_silgen_name("GetFrontProcess")
private func _GetFrontProcess(_ psn: UnsafeMutablePointer<ProcessSerialNum>) -> OSStatus

@_silgen_name("GetProcessPID")
private func _GetProcessPID(_ psn: UnsafePointer<ProcessSerialNum>, _ pid: UnsafeMutablePointer<pid_t>) -> OSStatus

@_silgen_name("GetProcessForPID")
private func _GetProcessForPID(_ pid: pid_t, _ psn: UnsafeMutablePointer<ProcessSerialNum>) -> OSStatus

@_silgen_name("SetFrontProcessWithOptions")
private func _SetFrontProcessWithOptions(_ psn: UnsafePointer<ProcessSerialNum>, _ options: UInt32) -> OSStatus

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ windowId: UnsafeMutablePointer<CGWindowID>) -> AXError

private typealias SLPSSetFrontProcessWithOptionsFn =
    @convention(c) (UnsafeMutableRawPointer, CGWindowID, UInt32) -> Int32

private let cachedSLPSSetFrontProcess: SLPSSetFrontProcessWithOptionsFn? = {
    guard let sl = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let sym = dlsym(sl, "_SLPSSetFrontProcessWithOptions")
    else { return nil }
    return unsafeBitCast(sym, to: SLPSSetFrontProcessWithOptionsFn.self)
}()

/// Low-level macOS Window Server process activation & minimal Accessibility
/// helpers for human-driven window focus and close button actions.
public enum ProcessFocus {
    private static let axTimeout: Float = 0.5

    public static func frontProcessPid() -> pid_t? {
        var psn = ProcessSerialNum(highLongOfPSN: 0, lowLongOfPSN: 0)
        guard _GetFrontProcess(&psn) == 0 else { return nil }
        var pid: pid_t = 0
        guard _GetProcessPID(&psn, &pid) == 0 else { return nil }
        return pid
    }

    @discardableResult
    public static func restoreFrontProcess(pid: pid_t) -> Bool {
        var psn = ProcessSerialNum(highLongOfPSN: 0, lowLongOfPSN: 0)
        guard _GetProcessForPID(pid, &psn) == 0 else { return false }
        return _SetFrontProcessWithOptions(&psn, 0) == 0
    }

    @discardableResult
    public static func focusFrontProcessWindow(pid: pid_t, windowId: CGWindowID) -> Bool {
        guard let fn = cachedSLPSSetFrontProcess else { return false }
        var psn = ProcessSerialNum(highLongOfPSN: 0, lowLongOfPSN: 0)
        guard _GetProcessForPID(pid, &psn) == 0 else { return false }
        let kCPSUserGenerated: UInt32 = 0x200
        return withUnsafeMutablePointer(to: &psn) { ptr in
            fn(UnsafeMutableRawPointer(ptr), windowId, kCPSUserGenerated) == 0
        }
    }

    public static func setAXFrontmost(pid: pid_t) {
        guard AXIsProcessTrusted() else { return }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, axTimeout)
        _ = AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }

    public static func axWindowElement(pid: pid_t, windowId: CGWindowID, timeout: Float = 0.5) -> AXUIElement? {
        guard AXIsProcessTrusted() else { return nil }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, timeout)
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &raw) == .success,
              let list = raw as? [AXUIElement]
        else { return nil }
        for win in list {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(win, &wid) == .success, wid == windowId {
                AXUIElementSetMessagingTimeout(win, timeout)
                return win
            }
        }
        return nil
    }

    public static func hasAXWindow(pid: pid_t, windowId: CGWindowID) -> Bool {
        axWindowElement(pid: pid, windowId: windowId, timeout: 0.3) != nil
    }

    /// Raises `windowId` (unminimizing if needed) via Accessibility `kAXRaiseAction`.
    @discardableResult
    public static func raiseAXWindow(pid: pid_t, windowId: CGWindowID, timeout: Float = 0.5) -> Bool {
        guard let win = axWindowElement(pid: pid, windowId: windowId, timeout: timeout) else {
            return false
        }
        var minimized: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minimized) == .success,
           ((minimized as? Bool) == true || (minimized as? NSNumber)?.boolValue == true) {
            _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return AXUIElementPerformAction(win, kAXRaiseAction as CFString) == .success
    }

    /// Presses ONLY the window's native Accessibility `kAXCloseButtonAttribute`.
    /// Never terminates or sends signals to the owning process.
    public static func pressCloseButton(pid: pid_t, windowId: CGWindowID) throws {
        guard AXIsProcessTrusted() else {
            throw ScreenControlError.permissionDenied("accessibility_permission_required")
        }
        guard let win = axWindowElement(pid: pid, windowId: windowId, timeout: 0.5) else {
            throw ScreenControlError.notFound("window_not_accessible")
        }
        var rawBtn: CFTypeRef?
        guard AXUIElementCopyAttributeValue(win, kAXCloseButtonAttribute as CFString, &rawBtn) == .success,
              let btn = rawBtn,
              CFGetTypeID(btn) == AXUIElementGetTypeID()
        else {
            throw ScreenControlError.unsupported("window_has_no_close_button")
        }
        let closeBtn = btn as! AXUIElement
        AXUIElementSetMessagingTimeout(closeBtn, 0.5)
        let err = AXUIElementPerformAction(closeBtn, kAXPressAction as CFString)
        guard err == .success else {
            throw ScreenControlError.internalError("ax_close_button_failed_\(err.rawValue)")
        }
    }

    /// Moves and resizes `windowId` via Accessibility (`AXSize` -> `AXPosition` -> `AXSize`
    /// so macOS does not clamp or shrink a window crossing displays of different dimensions).
    public static func setWindowBounds(pid: pid_t, windowId: CGWindowID, bounds: CGRect) throws {
        guard AXIsProcessTrusted() else {
            throw ScreenControlError.permissionDenied("accessibility_permission_required")
        }
        guard bounds.width.isFinite, bounds.height.isFinite, bounds.origin.x.isFinite, bounds.origin.y.isFinite,
              bounds.width > 0, bounds.height > 0
        else {
            throw ScreenControlError.invalidArgument("invalid_window_bounds")
        }
        guard let win = axWindowElement(pid: pid, windowId: windowId, timeout: 0.5) else {
            throw ScreenControlError.notFound("window_not_accessible")
        }
        var sz = CGSize(width: bounds.width, height: bounds.height)
        var pt = CGPoint(x: bounds.origin.x, y: bounds.origin.y)
        if let sizeVal = AXValueCreate(.cgSize, &sz) {
            _ = AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, sizeVal)
        }
        if let posVal = AXValueCreate(.cgPoint, &pt) {
            let posErr = AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, posVal)
            if posErr != .success {
                throw ScreenControlError.internalError("ax_set_position_failed_\(posErr.rawValue)")
            }
        }
        if let sizeVal = AXValueCreate(.cgSize, &sz) {
            _ = AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, sizeVal)
        }
    }
}
