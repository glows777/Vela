import CScreenControlVersion
import Foundation

/// Synthetic CGEvent `kCGEventSourceUserData` sentinel ("VELASCRN") stamped on
/// every pointer, scroll, keyboard, media, and lock-screen event emitted by
/// `vela-screen-control`. Slice 4's local physical `Esc` 1.5s privacy-curtain
/// escape listener uses this sentinel to ignore remote synthetic inputs.
public let velaSyntheticEventSentinel: Int64 = 0x56454C415343524E

public struct VersionMetadata: Codable, Equatable, Sendable {
    public let version: String
    public let platform: String
    public let arch: String
    public let capabilities: [String]
    public let sentinel: String

    public init(
        version: String = ScreenControlVersion.current,
        platform: String = "darwin",
        arch: String = ScreenControlVersion.currentArch,
        capabilities: [String] = ScreenControlVersion.capabilities,
        sentinel: String = ScreenControlVersion.sentinelHex
    ) {
        self.version = version
        self.platform = platform
        self.arch = arch
        self.capabilities = capabilities
        self.sentinel = sentinel
    }
}

public enum ScreenControlVersion {
    public static var current: String {
        String(cString: vela_screen_control_version())
    }

    public static var currentArch: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "amd64"
        #else
        return "unknown"
        #endif
    }

    public static let sentinelHex = String(format: "0x%016llx", UInt64(bitPattern: velaSyntheticEventSentinel))

    public static let capabilities: [String] = [
        "pointer",
        "scroll",
        "scroll_to",
        "key",
        "text",
        "windows",
        "clipboard",
        "lock_screen",
        "synthetic_sentinel",
    ]
}
