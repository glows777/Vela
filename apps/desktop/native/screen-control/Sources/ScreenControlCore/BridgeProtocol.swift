import Foundation

/// Maximum allowed single NDJSON request line length on `--stdio-bridge` (2 MiB).
public let bridgeMaxLineBytes = 2 * 1024 * 1024

public struct BridgeRequest: Decodable, Sendable {
    public let id: UInt64
    public let op: String
    public let action: String?
    public let x: Double?
    public let y: Double?
    public let dx: Double?
    public let dy: Double?
    public let value: Double?
    public let axis: String?
    public let fresh: Bool?
    public let displayId: UInt32?
    public let windowId: UInt32?
    public let pid: Int32?
    public let width: Double?
    public let height: Double?
    public let key: String?
    public let modifiers: [String]?
    public let text: String?
    public let maxWidth: Int?
    public let quality: Double?
    public let password: String?
}

public struct BridgeResponseData: Encodable, Equatable, Sendable {
    public var windows: [WindowSummaryDTO]?
    public var window: WindowSummaryDTO?
    public var changeCount: Int?
    public var transient: Bool?
    public var text: String?
    public var locked: Bool?
    public var width: Int?
    public var height: Int?
    public var jpegBase64: String?
    public var status: UnlockStatus?
    public var message: String?
    public var value: Double?
    public var visible: Double?

    public init(
        windows: [WindowSummaryDTO]? = nil,
        window: WindowSummaryDTO? = nil,
        changeCount: Int? = nil,
        transient: Bool? = nil,
        text: String? = nil,
        locked: Bool? = nil,
        width: Int? = nil,
        height: Int? = nil,
        jpegBase64: String? = nil,
        status: UnlockStatus? = nil,
        message: String? = nil,
        value: Double? = nil,
        visible: Double? = nil
    ) {
        self.windows = windows
        self.window = window
        self.changeCount = changeCount
        self.transient = transient
        self.text = text
        self.locked = locked
        self.width = width
        self.height = height
        self.jpegBase64 = jpegBase64
        self.status = status
        self.message = message
        self.value = value
        self.visible = visible
    }
}

public struct BridgeResponse: Encodable, Equatable, Sendable {
    public let id: UInt64
    public let ok: Bool
    public let data: BridgeResponseData?
    public let error: String?

    public static func success(id: UInt64, data: BridgeResponseData? = nil) -> BridgeResponse {
        BridgeResponse(id: id, ok: true, data: data, error: nil)
    }

    public static func failure(id: UInt64, error: String) -> BridgeResponse {
        BridgeResponse(id: id, ok: false, data: nil, error: error)
    }
}

/// Injectable backend protocol enabling 100% deterministic pure unit tests
/// of the `--stdio-bridge` NDJSON router without requiring TCC or a display.
public protocol ControlBackend {
    func pointer(action: PointerAction, fx: Double, fy: Double, displayId: UInt32?, windowId: UInt32?, fresh: Bool) throws
    func scroll(dx: Double, dy: Double, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws
    func scrollTo(value: Double, axis: String?, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws -> ScrollInfoDTO?
    func key(rawKey: String, action: String, modifiers: [String]) throws
    func text(_ input: String, windowId: UInt32?) throws
    func windowsList() -> [WindowSummaryDTO]
    func focusWindow(_ windowId: UInt32) throws -> WindowSummaryDTO
    func closeWindow(_ windowId: UInt32) throws
    func moveWindow(pid: Int32?, windowId: UInt32, bounds: RectDTO) throws
    func focusPrevious() -> WindowSummaryDTO?
    func clipboardGet() -> ClipboardSnapshot
    func clipboardSet(_ text: String) throws -> Int
    func lockStatus() -> Bool
    func lockCapture(displayId: UInt32?, maxWidth: Int, quality: Double) throws -> LockCaptureDTO
    func lockNow() throws
    func unlock(password: String) -> UnlockOutcomeDTO
}

public struct LiveControlBackend: ControlBackend {
    public init() {}

    public func pointer(action: PointerAction, fx: Double, fy: Double, displayId: UInt32?, windowId: UInt32?, fresh: Bool) throws {
        try RemoteInput.pointer(action: action, fx: fx, fy: fy, displayId: displayId, windowId: windowId, fresh: fresh)
    }

    public func scroll(dx: Double, dy: Double, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws {
        try RemoteInput.scroll(dx: dx, dy: dy, fx: fx, fy: fy, displayId: displayId, windowId: windowId)
    }

    public func scrollTo(value: Double, axis: String?, fx: Double?, fy: Double?, displayId: UInt32?, windowId: UInt32?) throws -> ScrollInfoDTO? {
        try RemoteInput.scrollTo(value: value, axis: axis, fx: fx, fy: fy, displayId: displayId, windowId: windowId)
    }

    public func key(rawKey: String, action: String, modifiers: [String]) throws {
        try RemoteInput.key(rawKey: rawKey, action: action, modifiers: modifiers)
    }

    public func text(_ input: String, windowId: UInt32?) throws {
        try RemoteInput.text(input, windowId: windowId)
    }

    public func windowsList() -> [WindowSummaryDTO] {
        WindowManager.list()
    }

    public func focusWindow(_ windowId: UInt32) throws -> WindowSummaryDTO {
        try WindowManager.focusWindow(windowId)
    }

    public func closeWindow(_ windowId: UInt32) throws {
        try WindowManager.closeWindow(windowId)
    }

    public func moveWindow(pid: Int32?, windowId: UInt32, bounds: RectDTO) throws {
        try WindowManager.moveWindow(pid: pid, windowId: windowId, bounds: bounds)
    }

    public func focusPrevious() -> WindowSummaryDTO? {
        WindowManager.focusPrevious()
    }

    public func clipboardGet() -> ClipboardSnapshot {
        ClipboardManager.get()
    }

    public func clipboardSet(_ text: String) throws -> Int {
        try ClipboardManager.set(text)
    }

    public func lockStatus() -> Bool {
        LockScreen.isLocked
    }

    public func lockCapture(displayId: UInt32?, maxWidth: Int, quality: Double) throws -> LockCaptureDTO {
        try LockScreen.captureJPEG(displayId: displayId, maxWidth: maxWidth, quality: quality)
    }

    public func lockNow() throws {
        try LockScreen.lockNow()
    }

    public func unlock(password: String) -> UnlockOutcomeDTO {
        LockScreen.unlock(password: password)
    }
}

/// Scrubs known transient secrets from any outbound error string.
public enum SecretRedactor {
    public static func sanitize(_ message: String, secret: String?) -> String {
        guard let secret, !secret.isEmpty else { return message }
        return message.replacingOccurrences(of: secret, with: "[REDACTED]")
    }
}

/// Decodes, validates, and dispatches single NDJSON lines for `--stdio-bridge`.
/// Guarantees that malformed requests or errors NEVER echo `password`.
public final class BridgeRouter {
    public static let oversizeErrorResponseData = Data("{\"id\":0,\"ok\":false,\"error\":\"request_line_too_large\"}".utf8)

    private let backend: ControlBackend
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public init(backend: ControlBackend = LiveControlBackend()) {
        self.backend = backend
        self.encoder.outputFormatting = [.withoutEscapingSlashes]
    }

    /// Processes a single UTF-8 NDJSON request payload and returns a JSON line (without trailing `\n`).
    public func handleLineData(_ lineData: Data) -> Data {
        if lineData.count > bridgeMaxLineBytes {
            return Self.oversizeErrorResponseData
        }

        let req: BridgeRequest
        do {
            req = try decoder.decode(BridgeRequest.self, from: lineData)
        } catch {
            // Never echo raw JSON or DecodingError debug descriptions (may contain password).
            return encodeResponse(.failure(id: 0, error: "malformed_request_json"))
        }

        let response = dispatch(req)
        return encodeResponse(response)
    }

    public func dispatch(_ req: BridgeRequest) -> BridgeResponse {
        let secret = req.op == "unlock" ? req.password : nil
        do {
            switch req.op {
            case "pointer":
                guard let actionRaw = req.action,
                      let action = PointerAction(rawValue: actionRaw),
                      let x = req.x, x.isFinite,
                      let y = req.y, y.isFinite
                else {
                    return .failure(id: req.id, error: "invalid_pointer_args")
                }
                try backend.pointer(
                    action: action,
                    fx: x,
                    fy: y,
                    displayId: req.displayId,
                    windowId: req.windowId,
                    fresh: req.fresh ?? false
                )
                return .success(id: req.id)

            case "scroll":
                guard let dx = req.dx, dx.isFinite,
                      let dy = req.dy, dy.isFinite
                else {
                    return .failure(id: req.id, error: "invalid_scroll_args")
                }
                try backend.scroll(
                    dx: dx,
                    dy: dy,
                    fx: req.x,
                    fy: req.y,
                    displayId: req.displayId,
                    windowId: req.windowId
                )
                return .success(id: req.id)

            case "scroll_to":
                guard let value = req.value, value.isFinite else {
                    return .failure(id: req.id, error: "invalid_scroll_to_args")
                }
                let info = try backend.scrollTo(
                    value: value,
                    axis: req.axis,
                    fx: req.x,
                    fy: req.y,
                    displayId: req.displayId,
                    windowId: req.windowId
                )
                return .success(
                    id: req.id,
                    data: info.map { BridgeResponseData(value: $0.value, visible: $0.visible) }
                )

            case "key":
                guard let rawKey = req.key, !rawKey.isEmpty else {
                    return .failure(id: req.id, error: "invalid_key_args")
                }
                try backend.key(
                    rawKey: rawKey,
                    action: req.action ?? "press",
                    modifiers: req.modifiers ?? []
                )
                return .success(id: req.id)

            case "text":
                guard let text = req.text else {
                    return .failure(id: req.id, error: "invalid_text_args")
                }
                try backend.text(text, windowId: req.windowId)
                return .success(id: req.id)

            case "windows_list":
                return .success(id: req.id, data: BridgeResponseData(windows: backend.windowsList()))

            case "focus_window":
                guard let wid = req.windowId, wid != 0 else {
                    return .failure(id: req.id, error: "invalid_window_id")
                }
                let focused = try backend.focusWindow(wid)
                return .success(id: req.id, data: BridgeResponseData(window: focused))

            case "close_window":
                guard let wid = req.windowId, wid != 0 else {
                    return .failure(id: req.id, error: "invalid_window_id")
                }
                try backend.closeWindow(wid)
                return .success(id: req.id)

            case "move_window":
                guard let wid = req.windowId, wid != 0,
                      let x = req.x, x.isFinite,
                      let y = req.y, y.isFinite,
                      let w = req.width, w.isFinite, w > 0,
                      let h = req.height, h.isFinite, h > 0
                else {
                    return .failure(id: req.id, error: "invalid_move_window_args")
                }
                try backend.moveWindow(
                    pid: req.pid,
                    windowId: wid,
                    bounds: RectDTO(x: x, y: y, width: w, height: h)
                )
                return .success(id: req.id)

            case "focus_previous":
                let prev = backend.focusPrevious()
                return .success(id: req.id, data: BridgeResponseData(window: prev))

            case "clipboard_get":
                let snap = backend.clipboardGet()
                return .success(
                    id: req.id,
                    data: BridgeResponseData(
                        changeCount: snap.changeCount,
                        transient: snap.transient,
                        text: snap.transient ? nil : snap.text
                    )
                )

            case "clipboard_set":
                guard let text = req.text else {
                    return .failure(id: req.id, error: "invalid_clipboard_args")
                }
                let changeCount = try backend.clipboardSet(text)
                return .success(id: req.id, data: BridgeResponseData(changeCount: changeCount))

            case "lock_status":
                return .success(id: req.id, data: BridgeResponseData(locked: backend.lockStatus()))

            case "lock_capture":
                let maxWidth = req.maxWidth ?? 1280
                let quality = req.quality ?? 0.72
                let cap = try backend.lockCapture(
                    displayId: req.displayId,
                    maxWidth: maxWidth,
                    quality: quality
                )
                return .success(
                    id: req.id,
                    data: BridgeResponseData(
                        width: cap.width,
                        height: cap.height,
                        jpegBase64: cap.jpegBase64
                    )
                )

            case "lock_now":
                try backend.lockNow()
                return .success(id: req.id)

            case "unlock":
                guard let password = req.password, !password.isEmpty else {
                    return .success(
                        id: req.id,
                        data: BridgeResponseData(status: .error, message: "empty_password")
                    )
                }
                let outcome = backend.unlock(password: password)
                let safeMessage = outcome.message.map { SecretRedactor.sanitize($0, secret: secret) }
                return .success(
                    id: req.id,
                    data: BridgeResponseData(status: outcome.status, message: safeMessage)
                )

            default:
                return .failure(id: req.id, error: "unsupported_op")
            }
        } catch let err as ScreenControlError {
            return .failure(id: req.id, error: SecretRedactor.sanitize(err.description, secret: secret))
        } catch {
            return .failure(id: req.id, error: SecretRedactor.sanitize("internal_error", secret: secret))
        }
    }

    private func encodeResponse(_ response: BridgeResponse) -> Data {
        (try? encoder.encode(response)) ?? Data("{\"id\":0,\"ok\":false,\"error\":\"encode_failed\"}".utf8)
    }
}
