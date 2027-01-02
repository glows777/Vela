import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Wire-compatible window summary aligned with `ScreenWindowSummary` in `screen-protocol-types.ts`.
public struct WindowSummaryDTO: Codable, Equatable, Sendable {
    public let id: UInt32
    public let pid: Int32
    public let app: String
    public let bundleId: String?
    public let title: String
    public let bounds: RectDTO
    public let displayId: UInt32
    public let focused: Bool
    public let icon: String?

    public init(
        id: UInt32,
        pid: Int32,
        app: String,
        bundleId: String?,
        title: String,
        bounds: RectDTO,
        displayId: UInt32,
        focused: Bool,
        icon: String? = nil
    ) {
        self.id = id
        self.pid = pid
        self.app = app
        self.bundleId = bundleId
        self.title = title
        self.bounds = bounds
        self.displayId = displayId
        self.focused = focused
        self.icon = icon
    }
}

/// Thread-safe, bounded in-memory cache that encodes macOS app icons into compact
/// 48x48 (24pt @ 2x) PNG base64 strings for Remote Screen window lists.
public final class AppIconCache: @unchecked Sendable {
    public static let defaultPixelSize = 48
    public static let defaultMaxPNGBytes = 8 * 1024
    public static let defaultMaxEntries = 128

    private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

    private let lock = NSLock()
    private let pixelSize: Int
    private let maxPNGBytes: Int
    private let maxEntries: Int
    private var entries: [String: String?] = [:]
    private var order: [String] = []

    public init(
        pixelSize: Int = defaultPixelSize,
        maxPNGBytes: Int = defaultMaxPNGBytes,
        maxEntries: Int = defaultMaxEntries
    ) {
        self.pixelSize = max(1, pixelSize)
        self.maxPNGBytes = max(1, maxPNGBytes)
        self.maxEntries = max(1, maxEntries)
    }

    public static func cacheKey(bundleId: String?, pid: pid_t) -> String {
        if let bid = bundleId, !bid.isEmpty {
            return bid
        }
        return "pid:\(pid)"
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return entries.count
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        entries.removeAll(keepingCapacity: false)
        order.removeAll(keepingCapacity: false)
    }

    public func icon(forKey key: String, loader: () -> NSImage?) -> String? {
        lock.lock()
        if let cached = entries[key] {
            lock.unlock()
            return cached
        }
        lock.unlock()

        let encoded: String? = autoreleasepool {
            loader().flatMap {
                Self.encodePNG($0, pixelSize: pixelSize, maxBytes: maxPNGBytes)
            }
        }

        lock.lock()
        defer { lock.unlock() }
        if let existing = entries[key] {
            return existing
        }
        if entries.count >= maxEntries, !order.isEmpty {
            let evicted = order.removeFirst()
            entries.removeValue(forKey: evicted)
        }
        entries[key] = encoded
        order.append(key)
        return encoded
    }

    /// Resolves and caches a running macOS app's icon via `NSRunningApplication.icon`,
    /// falling back to `NSWorkspace.shared.icon(forFile:)` when needed.
    public func resolveIcon(running: NSRunningApplication?, pid: pid_t) -> String? {
        let key = Self.cacheKey(bundleId: running?.bundleIdentifier, pid: pid)
        return icon(forKey: key) {
            if let direct = running?.icon {
                return direct
            }
            if let bundlePath = running?.bundleURL?.path, !bundlePath.isEmpty {
                return NSWorkspace.shared.icon(forFile: bundlePath)
            }
            return nil
        }
    }

    /// Renders `image` into an exact `pixelSize x pixelSize` sRGB PNG and returns its
    /// base64 string when the encoded PNG is within `maxBytes`, otherwise `nil`.
    public static func encodePNG(
        _ image: NSImage,
        pixelSize: Int = defaultPixelSize,
        maxBytes: Int = defaultMaxPNGBytes
    ) -> String? {
        autoreleasepool {
            guard pixelSize > 0, maxBytes >= pngSignature.count else { return nil }
            guard let rendered = renderCGImage(image, pixelSize: pixelSize) else { return nil }
            guard let pngData = encodeCGImageAsPNG(rendered) else { return nil }
            guard pngData.count >= pngSignature.count, pngData.count <= maxBytes else { return nil }
            guard pngData.starts(with: pngSignature) else { return nil }
            return pngData.base64EncodedString()
        }
    }

    private static func renderCGImage(_ image: NSImage, pixelSize: Int) -> CGImage? {
        let side = CGFloat(pixelSize)
        var proposed = NSRect(x: 0, y: 0, width: side, height: side)
        if let src = image.cgImage(forProposedRect: &proposed, context: nil, hints: nil) {
            let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
            guard let ctx = CGContext(
                data: nil,
                width: pixelSize,
                height: pixelSize,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else {
                return nil
            }
            ctx.interpolationQuality = .high
            let srcW = CGFloat(max(1, src.width))
            let srcH = CGFloat(max(1, src.height))
            let scale = min(side / srcW, side / srcH)
            let drawW = srcW * scale
            let drawH = srcH * scale
            let drawRect = CGRect(
                x: (side - drawW) * 0.5,
                y: (side - drawH) * 0.5,
                width: drawW,
                height: drawH
            )
            ctx.draw(src, in: drawRect)
            return ctx.makeImage()
        }

        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelSize,
            pixelsHigh: pixelSize,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .calibratedRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = NSSize(width: side, height: side)
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.current = nsCtx
        nsCtx.imageInterpolation = .high
        image.draw(
            in: NSRect(x: 0, y: 0, width: side, height: side),
            from: .zero,
            operation: .copy,
            fraction: 1.0
        )
        return rep.cgImage
    }

    private static func encodeCGImageAsPNG(_ cgImage: CGImage) -> Data? {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            data,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }
}

public struct TopWindowHit: Equatable, Sendable {
    public let id: CGWindowID
    public let pid: pid_t
    public let layer: Int
    public let bounds: CGRect
}

/// Pure, testable tracker for `focus_previous` history across window switches.
public struct PreviousWindowTracker: Equatable, Sendable {
    public private(set) var currentId: UInt32?
    public private(set) var previousId: UInt32?

    public init() {}

    /// Records observation of the currently focused window.
    public mutating func observeActive(_ windowId: UInt32?) {
        guard let wid = windowId, wid != 0 else { return }
        if currentId == nil {
            currentId = wid
        } else if currentId != wid {
            previousId = currentId
            currentId = wid
        }
    }

    /// Selects the window to activate for `focus_previous` given the current front-to-back list.
    public mutating func resolvePreviousTarget(from windows: [WindowSummaryDTO]) -> WindowSummaryDTO? {
        let active = windows.first(where: { $0.focused }) ?? windows.first
        observeActive(active?.id)

        if let prev = previousId, prev != currentId,
           let match = windows.first(where: { $0.id == prev }) {
            let oldCurrent = currentId
            currentId = match.id
            previousId = oldCurrent
            return match
        }

        // Fall back to the next window behind the currently active window (preferring a different window id).
        guard let activeId = active?.id else { return nil }
        if let fallback = windows.first(where: { $0.id != activeId }) {
            previousId = activeId
            currentId = fallback.id
            return fallback
        }
        return nil
    }
}

/// Human-driven macOS window listing, focus, close, and previous-window switching.
public enum WindowManager {
    private struct CachedWindowBounds {
        let windowId: CGWindowID
        let bounds: CGRect
        let expiresAt: TimeInterval
    }

    private static let stateLock = NSLock()
    private static var previousTracker = PreviousWindowTracker()
    private static var boundsCache: CachedWindowBounds?
    public static let iconCache = AppIconCache()

    /// Clears the lightweight single-window motion bounds cache.
    public static func invalidateBoundsCache(for windowId: CGWindowID? = nil) {
        stateLock.lock()
        defer { stateLock.unlock() }
        if let windowId, boundsCache?.windowId != windowId { return }
        boundsCache = nil
    }

    /// Lightweight `CGRect` lookup for high-frequency `.move` events in single-window
    /// mode: skips `NSRunningApplication` allocation, `_SLPSGetFrontProcess`, and
    /// display lookup, and caches the window bounds for `maxAge` seconds (default 50ms).
    public static func bounds(of id: CGWindowID, maxAge: TimeInterval = 0.05) -> CGRect? {
        let now = ProcessInfo.processInfo.systemUptime
        if maxAge > 0 {
            stateLock.lock()
            if let cached = boundsCache, cached.windowId == id, now < cached.expiresAt {
                stateLock.unlock()
                return cached.bounds
            }
            stateLock.unlock()
        }
        guard let arr = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
              let w = arr.first,
              (w[kCGWindowIsOnscreen as String] as? Bool) == true,
              let b = w[kCGWindowBounds as String] as? [String: Any]
        else {
            invalidateBoundsCache(for: id)
            return nil
        }
        let rect = CGRect(
            x: (b["X"] as? CGFloat) ?? 0,
            y: (b["Y"] as? CGFloat) ?? 0,
            width: (b["Width"] as? CGFloat) ?? 0,
            height: (b["Height"] as? CGFloat) ?? 0
        )
        if maxAge > 0 {
            stateLock.lock()
            boundsCache = CachedWindowBounds(windowId: id, bounds: rect, expiresAt: now + maxAge)
            stateLock.unlock()
        }
        return rect
    }

    /// System chrome owners excluded from controllable user window lists.
    public static let ignoredOwners: Set<String> = [
        "Window Server",
        "Dock",
        "Control Center",
        "Notification Center",
        "SystemUIServer",
        "WindowManager",
        "Spotlight",
        "loginwindow",
        "screencaptureui",
        "TextInputMenuAgent",
    ]

    /// Bundle identifiers for macOS system chrome (locale-independent, works on
    /// Chinese and other localized macOS installations where owner names translate).
    public static let ignoredBundleIdentifiers: Set<String> = [
        "com.apple.dock",
        "com.apple.controlcenter",
        "com.apple.notificationcenterui",
        "com.apple.Spotlight",
        "com.apple.systemuiserver",
        "com.apple.loginwindow",
        "com.apple.WindowManager",
        "com.apple.screencaptureui",
        "com.apple.TextInputMenuAgent",
    ]

    public static func isSystemChrome(app: String, bundleId: String?) -> Bool {
        if ignoredOwners.contains(app) { return true }
        if let bid = bundleId, ignoredBundleIdentifiers.contains(bid) { return true }
        return false
    }

    public static func displayID(for rect: CGRect) -> CGDirectDisplayID {
        var did: CGDirectDisplayID = 0
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(CGPoint(x: rect.midX, y: rect.midY), 1, &did, &count) == .success, count > 0 {
            return did
        }
        return CGMainDisplayID()
    }

    /// Enumerates visible layer-0 user windows front-to-back, skipping system
    /// overlays, invisible/tiny windows, and this helper's own process.
    public static func list() -> [WindowSummaryDTO] {
        let opts: CGWindowListOption = [.excludeDesktopElements, .optionOnScreenOnly]
        guard let arr = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        let me = ProcessInfo.processInfo.processIdentifier
        let frontPid = ProcessFocus.frontProcessPid()
        var markedFocused = false
        var out: [WindowSummaryDTO] = []

        for w in arr {
            guard let raw = parseEntry(w) else { continue }
            guard raw.pid != me else { continue }
            guard raw.layer == 0, raw.alpha > 0.05 else { continue }
            guard raw.bounds.width >= 120, raw.bounds.height >= 80 else { continue }
            guard !isSystemChrome(app: raw.app, bundleId: raw.bundleId) else { continue }

            let isFocused = !markedFocused && frontPid != nil && raw.pid == frontPid
            if isFocused { markedFocused = true }

            out.append(WindowSummaryDTO(
                id: raw.id,
                pid: raw.pid,
                app: raw.app,
                bundleId: raw.bundleId,
                title: raw.title,
                bounds: RectDTO(raw.bounds),
                displayId: displayID(for: raw.bounds),
                focused: isFocused,
                icon: iconCache.resolveIcon(running: raw.running, pid: raw.pid)
            ))
        }

        stateLock.lock()
        previousTracker.observeActive(out.first(where: { $0.focused })?.id)
        stateLock.unlock()

        return out
    }

    /// Looks up live bounds and metadata for a specific window id.
    public static func find(_ id: CGWindowID, includeOffscreen: Bool = false) -> WindowSummaryDTO? {
        guard let arr = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
              let w = arr.first,
              let raw = parseEntry(w)
        else { return nil }

        let onscreen = (w[kCGWindowIsOnscreen as String] as? Bool) == true
        if !onscreen {
            guard includeOffscreen else { return nil }
            guard let running = NSRunningApplication(processIdentifier: raw.pid), !running.isTerminated else {
                return nil
            }
            if !running.isHidden && !ProcessFocus.hasAXWindow(pid: raw.pid, windowId: id) {
                return nil
            }
        }

        let frontPid = ProcessFocus.frontProcessPid()
        return WindowSummaryDTO(
            id: raw.id,
            pid: raw.pid,
            app: raw.app,
            bundleId: raw.bundleId,
            title: raw.title,
            bounds: RectDTO(raw.bounds),
            displayId: displayID(for: raw.bounds),
            focused: frontPid != nil && raw.pid == frontPid,
            icon: iconCache.resolveIcon(running: raw.running, pid: raw.pid)
        )
    }

    public static func topWindow(at point: CGPoint, skipping: pid_t) -> TopWindowHit? {
        let opts: CGWindowListOption = [.excludeDesktopElements, .optionOnScreenOnly]
        guard let arr = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var did: CGDirectDisplayID = 0
        var count: UInt32 = 0
        let displayBounds = (CGGetDisplaysWithPoint(point, 1, &did, &count) == .success && count > 0)
            ? CGDisplayBounds(did)
            : CGRect.null

        for info in arr {
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid != skipping,
                  let wid = info[kCGWindowNumber as String] as? CGWindowID,
                  let b = info[kCGWindowBounds as String] as? [String: Any]
            else { continue }
            if ((info[kCGWindowAlpha as String] as? Double) ?? 1) < 0.05 { continue }
            let rect = CGRect(
                x: (b["X"] as? CGFloat) ?? 0,
                y: (b["Y"] as? CGFloat) ?? 0,
                width: (b["Width"] as? CGFloat) ?? 0,
                height: (b["Height"] as? CGFloat) ?? 0
            )
            guard rect.contains(point) else { continue }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0, !displayBounds.isNull, rect.contains(displayBounds) { continue }
            return TopWindowHit(id: wid, pid: pid, layer: layer, bounds: rect)
        }
        return nil
    }

    public static func isWindowVisibleAtPoint(windowId: CGWindowID, point: CGPoint) -> Bool {
        let opts: CGWindowListOption = [.excludeDesktopElements, .optionOnScreenOnly]
        guard let arr = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return true
        }
        for info in arr {
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            guard layer == 0 else { continue }
            guard let wid = info[kCGWindowNumber as String] as? CGWindowID,
                  let b = info[kCGWindowBounds as String] as? [String: Any]
            else { continue }
            let rect = CGRect(
                x: (b["X"] as? CGFloat) ?? 0,
                y: (b["Y"] as? CGFloat) ?? 0,
                width: (b["Width"] as? CGFloat) ?? 0,
                height: (b["Height"] as? CGFloat) ?? 0
            )
            if rect.contains(point) {
                return wid == windowId
            }
        }
        return false
    }

    public static func isFrontmost(windowId: CGWindowID, pid: pid_t) -> Bool {
        guard ProcessFocus.frontProcessPid() == pid else { return false }
        let wins = list()
        guard let idx = wins.firstIndex(where: { $0.id == windowId }) else { return false }
        let target = wins[idx].bounds.cgRect
        for above in wins[..<idx] where above.bounds.cgRect.intersects(target) {
            return false
        }
        return true
    }

    /// Brings the target window's app forward and raises the specific window via AX.
    public static func focusWindow(_ windowId: UInt32) throws -> WindowSummaryDTO {
        guard let target = find(windowId, includeOffscreen: true) else {
            throw ScreenControlError.notFound("window_\(windowId)_not_found")
        }

        // Snapshot current active window before switching so focus_previous can return to it.
        let before = list()
        stateLock.lock()
        previousTracker.observeActive(before.first(where: { $0.focused })?.id)
        previousTracker.observeActive(target.id)
        stateLock.unlock()

        bringForward(windowId: target.id, pid: target.pid)
        invalidateBoundsCache(for: target.id)
        return find(windowId, includeOffscreen: true) ?? target
    }

    public static func closeWindow(_ windowId: UInt32) throws {
        guard let target = find(windowId, includeOffscreen: true) else {
            throw ScreenControlError.notFound("window_\(windowId)_not_found")
        }
        invalidateBoundsCache(for: target.id)
        try ProcessFocus.pressCloseButton(pid: target.pid, windowId: target.id)
    }

    public static func moveWindow(pid: pid_t?, windowId: UInt32, bounds: RectDTO) throws {
        let resolvedPid: pid_t
        if let p = pid, p > 0 {
            resolvedPid = p
        } else if let target = find(windowId, includeOffscreen: true) {
            resolvedPid = target.pid
        } else {
            throw ScreenControlError.notFound("window_\(windowId)_not_found")
        }
        try ProcessFocus.setWindowBounds(pid: resolvedPid, windowId: windowId, bounds: bounds.cgRect)
        invalidateBoundsCache(for: windowId)
    }

    public static func focusPrevious() -> WindowSummaryDTO? {
        let windows = list()
        stateLock.lock()
        let target = previousTracker.resolvePreviousTarget(from: windows)
        stateLock.unlock()

        guard let target else { return nil }
        bringForward(windowId: target.id, pid: target.pid)
        return find(target.id, includeOffscreen: true) ?? target
    }

    public static func bringForward(windowId: CGWindowID, pid: pid_t) {
        let running = NSRunningApplication(processIdentifier: pid)
        if running?.isHidden == true {
            running?.unhide()
        }
        let trusted = AXIsProcessTrusted()
        let ignoreOthers = NSApplication.ActivationOptions(rawValue: 1 << 1)

        // Pass 1: CPS front process + AXRaise.
        if !ProcessFocus.restoreFrontProcess(pid: pid) {
            running?.activate(options: ignoreOthers)
        }
        _ = waitUntil(timeout: 0.2, pollUs: 5_000) { ProcessFocus.frontProcessPid() == pid }
        if trusted {
            _ = ProcessFocus.raiseAXWindow(pid: pid, windowId: windowId)
        }
        if waitUntil(timeout: 0.12, pollUs: 10_000, { isFrontmost(windowId: windowId, pid: pid) }) {
            return
        }

        // Pass 2: SkyLight user-generated window focus + AXFrontmost + NSRunningApplication.
        _ = ProcessFocus.focusFrontProcessWindow(pid: pid, windowId: windowId)
        if trusted {
            ProcessFocus.setAXFrontmost(pid: pid)
        }
        running?.activate(options: ignoreOthers)
        _ = waitUntil(timeout: 0.15, pollUs: 5_000) { ProcessFocus.frontProcessPid() == pid }
        if trusted {
            _ = ProcessFocus.raiseAXWindow(pid: pid, windowId: windowId)
        }
    }

    public static func ensureFrontmostApp(windowId: CGWindowID, pid: pid_t) {
        let front = ProcessFocus.frontProcessPid() ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
        guard front != pid else { return }
        bringForward(windowId: windowId, pid: pid)
        usleep(80_000)
    }

    public static func ensureFront(windowId: CGWindowID, pid: pid_t, at point: CGPoint) {
        guard !isWindowVisibleAtPoint(windowId: windowId, point: point) else { return }
        bringForward(windowId: windowId, pid: pid)
        usleep(80_000)
    }

    private struct RawWindow {
        let id: CGWindowID
        let pid: pid_t
        let app: String
        let bundleId: String?
        let running: NSRunningApplication?
        let title: String
        let bounds: CGRect
        let layer: Int
        let alpha: Double
    }

    private static func parseEntry(_ w: [String: Any]) -> RawWindow? {
        guard let id = w[kCGWindowNumber as String] as? CGWindowID,
              let pid = w[kCGWindowOwnerPID as String] as? pid_t,
              let b = w[kCGWindowBounds as String] as? [String: Any]
        else { return nil }
        let rect = CGRect(
            x: (b["X"] as? CGFloat) ?? 0,
            y: (b["Y"] as? CGFloat) ?? 0,
            width: (b["Width"] as? CGFloat) ?? 0,
            height: (b["Height"] as? CGFloat) ?? 0
        )
        let running = NSRunningApplication(processIdentifier: pid)
        let app = running?.localizedName ?? (w[kCGWindowOwnerName as String] as? String) ?? "App"
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        let alpha = (w[kCGWindowAlpha as String] as? Double) ?? 1.0
        return RawWindow(
            id: id,
            pid: pid,
            app: app,
            bundleId: running?.bundleIdentifier,
            running: running,
            title: (w[kCGWindowName as String] as? String) ?? "",
            bounds: rect,
            layer: layer,
            alpha: alpha
        )
    }

    private static func waitUntil(timeout: TimeInterval, pollUs: useconds_t = 10_000, _ check: () -> Bool) -> Bool {
        if check() { return true }
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        while ProcessInfo.processInfo.systemUptime < deadline {
            usleep(pollUs)
            if check() { return true }
        }
        return check()
    }
}
