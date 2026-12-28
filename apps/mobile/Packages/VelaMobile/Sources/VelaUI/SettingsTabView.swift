#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Complete Settings tab: Host Bridge status (`getBridgeInfo`), Remote SSH / `--via` machine
/// management, optional Bark/Lark & Herdr Notifications, Mono appearance + 4-tier text sizing,
/// 7-day Personal Signing countdown warning, and Paper Press intro replay.
public struct SettingsTabView: View {
    @Bindable private var session: BridgeSessionModel
    private let onRepairBridge: () -> Void
    private let onReplayPaperPress: () -> Void
    private let onUnpairError: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    @State private var bridgeInfo: BridgeInfo?
    @State private var notificationSummary: BridgeNotificationSettings?
    @State private var machineError: String?
    @State private var connectingMachine: String?
    @State private var copiedHintId: String?
    @State private var showAddMachine = false
    @State private var renameMachineTarget: HerdrMachine?
    @State private var confirmRemoveMachine: HerdrMachine?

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

    private var machines: [HerdrMachine] {
        session.snapshot?.machines ?? []
    }

    private var notificationSummaryLabel: String {
        guard let summary = notificationSummary else { return VelaL10n.tr("Configure") }
        var active: [String] = []
        if summary.barkEnabled { active.append("Bark") }
        if summary.larkEnabled { active.append("Lark") }
        return active.isEmpty ? VelaL10n.tr("Off") : active.joined(separator: " · ")
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                if let expiry = session.signingExpiry, expiry.isExpiringSoon() {
                    let countdown = VelaL10n.formatExpiryCountdown(expiry)
                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(colors.blocked)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(
                                    expiry.isExpired()
                                        ? VelaL10n.r("Personal signing expired")
                                        : VelaL10n.r("Personal signing expires in \(countdown)")
                                )
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(colors.blocked)
                                Text(VelaL10n.r("Re-run ./scripts/install-device.sh from your Mac before launch fails."))
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                        }
                        .padding(.vertical, 2)
                        .accessibilityIdentifier("signingWarningBanner")
                    }
                }

                hostBridgeSection(colors: colors)

                Section(VelaL10n.r("Usage & Quotas")) {
                    NavigationLink {
                        UsageView(session: session)
                    } label: {
                        Label(VelaL10n.r("Usage"), systemImage: "chart.bar.xaxis")
                    }
                    .accessibilityIdentifier("settingsUsageLink")
                }

                Section(VelaL10n.r("Appearance (Mono)")) {
                    Picker(VelaL10n.r("Color Scheme"), selection: $session.appearance) {
                        ForEach(MonoAppearance.allCases) { option in
                            Text(option.title).tag(option)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("appearancePicker")

                    Picker(VelaL10n.r("Chat & Terminal Text Size"), selection: $session.chatTextSize) {
                        ForEach(ChatTextSize.allCases) { size in
                            Text(verbatim: "\(size.title) (\(size.badgeLabel))").tag(size)
                        }
                    }
                    .tint(VelaMonoColors.adaptiveInkSecondary)

                    Button {
                        if let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                            openURL(settingsURL)
                        }
                    } label: {
                        HStack {
                            Label(VelaL10n.r("Language"), systemImage: "globe")
                                .foregroundStyle(colors.ink)
                            Spacer()
                            Text(verbatim: VelaL10n.resolvedLanguageAutonym())
                                .font(.subheadline)
                                .foregroundStyle(colors.inkSecondary)
                            Image(systemName: "arrow.up.forward")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                    .accessibilityIdentifier("settingsLanguageRow")

                    Button {
                        onReplayPaperPress()
                    } label: {
                        Label(VelaL10n.r("Replay Paper Press intro"), systemImage: "arrow.counterclockwise")
                    }
                    .accessibilityIdentifier("replayIntroSetting")
                }

                remoteMachinesSection(colors: colors)

                Section(VelaL10n.r("Notifications & Herdr")) {
                    NavigationLink {
                        SettingsNotificationsView(
                            session: session,
                            onSummaryChanged: { updated in
                                notificationSummary = updated
                            }
                        )
                    } label: {
                        HStack {
                            Label(VelaL10n.r("Push Webhooks & Herdr"), systemImage: "bell.badge")
                            Spacer()
                            Text(notificationSummaryLabel)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                        }
                    }
                    .accessibilityIdentifier("settingsNotificationsLink")
                }

                personalSigningSection(colors: colors)
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Settings"))
            .task(id: session.connectionStatus.isConnected) {
                guard session.connectionStatus.isConnected else { return }
                if let info = try? await session.getBridgeInfo() {
                    bridgeInfo = info
                }
                if let notif = try? await session.getNotificationSettings() {
                    notificationSummary = notif
                }
            }
            .sheet(isPresented: $showAddMachine) {
                AddMachineSheet(session: session) {
                    machineError = nil
                }
            }
            .sheet(item: $renameMachineTarget) { machine in
                RenameMachineSheet(session: session, machine: machine) {
                    machineError = nil
                }
            }
            .confirmationDialog(
                VelaL10n.r("Remove Machine?"),
                isPresented: Binding(
                    get: { confirmRemoveMachine != nil },
                    set: { if !$0 { confirmRemoveMachine = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let machine = confirmRemoveMachine {
                    Button(VelaL10n.r("Remove \(machine.name)"), role: .destructive) {
                        confirmRemoveMachine = nil
                        Task { await removeMachine(machine.name) }
                    }
                }
                Button(VelaL10n.r("Cancel"), role: .cancel) { confirmRemoveMachine = nil }
            } message: {
                if let machine = confirmRemoveMachine {
                    Text(VelaL10n.r("Removes '\(machine.name)' from herdr-core configuration on the Host Bridge."))
                }
            }
        }
    }

    // MARK: - Host Bridge Section

    private func hostBridgeSection(colors: VelaMonoColors) -> some View {
        Section(VelaL10n.r("Host Bridge (Tailscale)")) {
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
                            .truncationMode(.middle)
                    }
                    Spacer()
                    Text(connectionBadgeLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(session.connectionStatus.isConnected ? colors.live : colors.inkSecondary)
                }
            }

            if let info = bridgeInfo {
                HStack(spacing: 8) {
                    Text(verbatim: "\(info.coreName ?? "herdr-core") \(info.coreVersion ?? "–")")
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Spacer()
                    Text(info.velaDaemonConnected == true ? VelaL10n.r("Daemon Live") : VelaL10n.r("Daemon Off"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(info.velaDaemonConnected == true ? colors.live : colors.inkTertiary)
                    Text(VelaL10n.r("· \(info.connectedClients) clients"))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                }
                .accessibilityIdentifier("bridgeInfoDetails")
            }

            Button {
                session.reconnect()
            } label: {
                Label(VelaL10n.r("Reconnect Bridge"), systemImage: "arrow.triangle.2.circlepath")
            }

            Button {
                onRepairBridge()
            } label: {
                Label(VelaL10n.r("Re-pair Host Bridge"), systemImage: "qrcode.viewfinder")
            }
            .accessibilityIdentifier("repairBridge")

            Button(role: .destructive) {
                do {
                    try session.unpair()
                } catch {
                    onUnpairError(error.localizedDescription)
                }
            } label: {
                Label(VelaL10n.r("Disconnect & Clear Keychain"), systemImage: "trash")
            }
            .accessibilityIdentifier("unpairBridge")
        }
    }

    // MARK: - Remote Machines Section

    private func remoteMachinesSection(colors: VelaMonoColors) -> some View {
        Section {
            if let machineError {
                Text(machineError)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
            }

            if machines.isEmpty {
                Text(VelaL10n.r("No remote SSH / --via machines configured."))
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
            } else {
                ForEach(machines) { machine in
                    machineRow(machine, colors: colors)
                }
            }

            Button {
                showAddMachine = true
            } label: {
                Label(VelaL10n.r("Add Remote Machine…"), systemImage: "plus.circle")
            }
            .disabled(!session.connectionStatus.isConnected)
            .accessibilityIdentifier("addMachineButton")
        } header: {
            Text(VelaL10n.r("Remote Machines (SSH / --via)"))
        }
    }

    private func machineRow(_ machine: HerdrMachine, colors: VelaMonoColors) -> some View {
        let cmds = WorkspaceInspectorHelpers.buildSafeMachineCommands(
            machineName: machine.name,
            logoutLingerUser: machine.logoutLingerUser
        )
        let needsLogin = machine.state == "needs_login" || machine.state == "auth_required"
        let needsLinger = machine.keepsRunningAfterLogout == false

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                VelaStatusDot(state: machine.isOnline ? .live : (needsLogin ? .blocked : .idle))
                VStack(alignment: .leading, spacing: 2) {
                    Text(machine.name)
                        .font(.subheadline.weight(.semibold))
                    Text(machine.target.isEmpty ? machine.host : machine.target)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
                Spacer()
                Text(VelaL10n.machineStateLabel(machine.state))
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(machine.isOnline ? colors.live : colors.blocked)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(machine.isOnline ? colors.liveSoft : colors.blockedSoft, in: Capsule())
            }

            if let why = machine.why, !why.isEmpty {
                Text(why)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
            }

            if needsLogin {
                diagnosticCopyChip(
                    id: "login:\(machine.name)",
                    label: VelaL10n.tr("Login required:"),
                    command: cmds.loginCmd,
                    colors: colors
                )
            }

            if needsLinger {
                diagnosticCopyChip(
                    id: "linger:\(machine.name)",
                    label: VelaL10n.tr("Keep running after logout:"),
                    command: cmds.lingerCmd,
                    colors: colors
                )
            }

            HStack(spacing: 8) {
                Button {
                    Task { await reconnectMachine(machine.name) }
                } label: {
                    if connectingMachine == machine.name {
                        ProgressView().controlSize(.mini)
                    } else {
                        Text(VelaL10n.r("Reconnect"))
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(connectingMachine != nil)
                .accessibilityIdentifier("reconnectMachine_\(machine.name)")

                Button(VelaL10n.r("Rename")) {
                    renameMachineTarget = machine
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("renameMachine_\(machine.name)")

                Spacer()

                Button(VelaL10n.r("Remove"), role: .destructive) {
                    confirmRemoveMachine = machine
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("removeMachine_\(machine.name)")
            }
        }
        .padding(.vertical, 4)
    }

    private func diagnosticCopyChip(
        id: String,
        label: String,
        command: String,
        colors: VelaMonoColors
    ) -> some View {
        Button {
            UIPasteboard.general.string = command
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            copiedHintId = id
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                if copiedHintId == id { copiedHintId = nil }
            }
        } label: {
            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Text(command)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer()
                Image(systemName: copiedHintId == id ? "checkmark" : "doc.on.doc")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(copiedHintId == id ? colors.live : colors.inkSecondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    // MARK: - Personal Signing Section

    private func personalSigningSection(colors: VelaMonoColors) -> some View {
        Section(VelaL10n.r("Personal Signing")) {
            if let expiry = session.signingExpiry {
                let formattedDate = expiry.expirationDate.formatted(date: .abbreviated, time: .shortened)
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(expiry.profileName ?? VelaL10n.tr("Free Personal Profile"))
                            .font(.body.weight(.medium))
                        Text(VelaL10n.r("Expires \(formattedDate)"))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    Spacer()
                    Text(VelaL10n.formatExpiryCountdown(expiry))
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
                        Text(VelaL10n.r("Simulator Build"))
                            .font(.body.weight(.medium))
                        Text(VelaL10n.r("No embedded.mobileprovision present"))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    Spacer()
                    Text(VelaL10n.r("Unsigned"))
                        .font(.caption.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
            }
        }
    }

    private func reconnectMachine(_ name: String) async {
        connectingMachine = name
        machineError = nil
        defer { connectingMachine = nil }
        do {
            try await session.machineConnect(name)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            machineError = error.localizedDescription
        }
    }

    private func removeMachine(_ name: String) async {
        machineError = nil
        do {
            try await session.machineRm(name)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            machineError = error.localizedDescription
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
        case .connected: VelaL10n.tr("Live")
        case .connecting: VelaL10n.tr("Connecting")
        case .reconnecting(let attempt, _, _): VelaL10n.tr("Retry #\(attempt)")
        case .failed: VelaL10n.tr("Error")
        case .disconnected: VelaL10n.tr("Offline")
        }
    }

    private func normalizedSocketDisplay(for credentials: BridgeCredentials) -> String {
        (try? credentials.normalizedEndpoint().webSocketURL.absoluteString)
            ?? credentials.baseURL.absoluteString
    }
}
#endif
