#if os(iOS)
import SwiftUI
import VelaProtocol

/// Settings tab extracted cleanly from `VelaRootView` (Host Bridge, Mono Appearance,
/// 4-level Chat Text Size, Personal Signing countdown, and Replay Paper Press).
public struct SettingsTabView: View {
    @Bindable private var session: BridgeSessionModel
    private let onRepairBridge: () -> Void
    private let onReplayPaperPress: () -> Void
    private let onUnpairError: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme

    public init(
        session: BridgeSessionModel,
        onRepairBridge: @escaping () -> Void,
        onReplayPaperPress: @escaping () -> Void,
        onUnpairError: @escaping (String) -> Void
    ) {
        self.session = session
        self.onRepairBridge = onRepairBridge
        self.onReplayPaperPress = onReplayPaperPress
        self.onUnpairError = onUnpairError
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                Section("Host Bridge (Tailscale)") {
                    if let creds = session.credentials {
                        HStack(spacing: 12) {
                            VelaStatusDot(state: signalState(for: session.connectionStatus))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(creds.name)
                                    .font(.body.weight(.semibold))
                                Text(normalizedSocketDisplay(for: creds))
                                    .font(.caption.monospaced())
                                    .foregroundStyle(colors.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Text(connectionBadgeLabel)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(session.connectionStatus.isConnected ? colors.live : colors.inkSecondary)
                        }
                    }

                    Button {
                        session.reconnect()
                    } label: {
                        Label("Reconnect Bridge", systemImage: "arrow.triangle.2.circlepath")
                    }

                    Button {
                        onRepairBridge()
                    } label: {
                        Label("Re-pair Host Bridge", systemImage: "qrcode.viewfinder")
                    }
                    .accessibilityIdentifier("repairBridge")

                    Button(role: .destructive) {
                        do {
                            try session.unpair()
                        } catch {
                            onUnpairError(error.localizedDescription)
                        }
                    } label: {
                        Label("Disconnect & Clear Keychain", systemImage: "trash")
                    }
                    .accessibilityIdentifier("unpairBridge")
                }

                Section("Appearance (Mono)") {
                    Picker("Color Scheme", selection: $session.appearance) {
                        ForEach(MonoAppearance.allCases) { option in
                            Text(option.title).tag(option)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("appearancePicker")

                    Picker("Chat & Terminal Text Size", selection: $session.chatTextSize) {
                        ForEach(ChatTextSize.allCases) { size in
                            Text("\(size.title) (\(size.badgeLabel))").tag(size)
                        }
                    }

                    Button {
                        onReplayPaperPress()
                    } label: {
                        Label("Replay Paper Press intro", systemImage: "arrow.counterclockwise")
                    }
                    .accessibilityIdentifier("replayIntroSetting")
                }

                Section("Personal Signing") {
                    if let expiry = session.signingExpiry {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(expiry.profileName ?? "Free Personal Profile")
                                    .font(.body.weight(.medium))
                                Text("Expires \(expiry.expirationDate.formatted(date: .abbreviated, time: .shortened))")
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            Spacer()
                            Text(expiry.formattedCountdown())
                                .font(.caption.monospaced().weight(.bold))
                                .foregroundStyle(expiry.isExpiringSoon() ? colors.blocked : colors.live)
                        }
                    } else if let err = session.signingExpiryError {
                        Text(err)
                            .font(.footnote)
                            .foregroundStyle(colors.blocked)
                    } else {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Simulator Build")
                                    .font(.body.weight(.medium))
                                Text("No embedded.mobileprovision present")
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            Spacer()
                            Text("Unsigned")
                                .font(.caption.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                }
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle("Settings")
        }
    }

    private func signalState(for status: BridgeConnectionStatus) -> VelaSignalState {
        switch status {
        case .connected: .live
        case .connecting, .reconnecting: .running
        case .failed: .blocked
        case .disconnected: .idle
        }
    }

    private var connectionBadgeLabel: String {
        switch session.connectionStatus {
        case .connected: "Live"
        case .connecting: "Connecting"
        case .reconnecting(let attempt, _, _): "Retry #\(attempt)"
        case .failed: "Error"
        case .disconnected: "Offline"
        }
    }

    private func normalizedSocketDisplay(for credentials: BridgeCredentials) -> String {
        (try? credentials.normalizedEndpoint().webSocketURL.absoluteString)
            ?? credentials.baseURL.absoluteString
    }
}
#endif
