import Foundation
import VelaProtocol

/// Composer primary/secondary action mode shared across Herdr Chat and Projects v3 composers.
public enum ConversationComposerActionMode: Sendable, Equatable {
    /// Working with empty draft & no attachments: show Interrupt (stop) orb.
    case interrupt
    /// Working with non-empty draft/attachments and explicit Steer support: show Steer pill + Send orb.
    case steerAndSend
    /// Standard idle/sending or non-steer working state: show Send orb.
    case send
}

/// Priority-resolved banner visibility flags shared across Herdr & Projects status chrome.
public struct ConversationTurnBannerFlags: Sendable, Equatable {
    public let showActiveStatus: Bool
    public let showTurnError: Bool
    public let showTerminalError: Bool
    public let showSnooze: Bool
    public let showDisconnected: Bool

    public init(
        showActiveStatus: Bool,
        showTurnError: Bool,
        showTerminalError: Bool,
        showSnooze: Bool,
        showDisconnected: Bool
    ) {
        self.showActiveStatus = showActiveStatus
        self.showTurnError = showTurnError
        self.showTerminalError = showTerminalError
        self.showSnooze = showSnooze
        self.showDisconnected = showDisconnected
    }
}

/// Platform-neutral attachment descriptor used to build Herdr/Projects queue payloads.
public struct PendingAttachmentDescriptor: Sendable, Equatable {
    public let name: String
    public let data: Data

    public init(name: String, data: Data) {
        self.name = name
        self.data = data
    }
}

/// Cross-platform conversation chrome policy and formatting helpers (unit-tested on macOS & iOS).
public enum ConversationChromePolicy {
    private static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "heic", "heif",
    ]

    /// Formats an elapsed duration in milliseconds (`0s`, `45s`, `2m`, `2m 5s`).
    public static func formatElapsed(_ ms: Int) -> String {
        let secs = max(0, ms / 1000)
        if secs < 60 { return "\(secs)s" }
        let mins = secs / 60
        let rem = secs % 60
        return rem > 0 ? "\(mins)m \(rem)s" : "\(mins)m"
    }

    /// True when `name` has a supported raster image filename extension.
    public static func isImageFilename(_ name: String) -> Bool {
        let ext = (name as NSString).pathExtension.lowercased()
        return imageExtensions.contains(ext)
    }

    /// Converts pending composer attachments into wire `HerdrQueueAttachmentInput` payloads.
    public static func makeQueueAttachmentInputs(
        from attachments: [PendingAttachmentDescriptor]
    ) -> [HerdrQueueAttachmentInput]? {
        guard !attachments.isEmpty else { return nil }
        return attachments.map { item in
            let ext = (item.name as NSString).pathExtension.lowercased()
            let isImg = imageExtensions.contains(ext)
            return HerdrQueueAttachmentInput(
                name: item.name,
                mimeType: isImg ? "image/\(ext == "jpg" ? "jpeg" : ext)" : nil,
                isImage: isImg,
                size: item.data.count,
                dataBase64: item.data.base64EncodedString()
            )
        }
    }

    /// Resolves whether the composer trailing action renders Interrupt, Steer+Send, or Send.
    public static func resolveComposerActionMode(
        isWorking: Bool,
        draft: String,
        attachmentCount: Int,
        supportsSteer: Bool
    ) -> ConversationComposerActionMode {
        let hasPayload =
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachmentCount > 0
        if isWorking && !hasPayload {
            return .interrupt
        }
        if isWorking && supportsSteer && hasPayload {
            return .steerAndSend
        }
        return .send
    }

    /// Resolves mutually prioritized status/error/snooze/disconnected banners so
    /// snoozed or disconnected sessions never double-stack redundant terminal errors.
    public static func resolveBannerFlags(
        hasActivePhase: Bool,
        hasTurnError: Bool,
        hasTerminalError: Bool,
        isSnoozed: Bool,
        isDisconnected: Bool
    ) -> ConversationTurnBannerFlags {
        let showTurnError = !hasActivePhase && hasTurnError
        let showTerminalError =
            !hasActivePhase && !showTurnError && !isSnoozed && !isDisconnected && hasTerminalError
        return ConversationTurnBannerFlags(
            showActiveStatus: hasActivePhase,
            showTurnError: showTurnError,
            showTerminalError: showTerminalError,
            showSnooze: isSnoozed,
            showDisconnected: isDisconnected
        )
    }
}
