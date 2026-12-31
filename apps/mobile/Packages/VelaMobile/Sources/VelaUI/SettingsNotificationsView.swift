#if os(iOS)
import Foundation
import SwiftUI
import UIKit
import VelaProtocol

/// `@MainActor @Observable` state controller for Host Bridge webhook notifications (`scope: "bridge"`),
/// ensuring writes (`Save` / `Send Test`) remain disabled until current server settings are loaded so
/// default empty form fields can never issue destructive `.clear` patches.
@MainActor
@Observable
public final class NotificationSettingsController {
    public var barkEnabled = false
    public var barkUrl = ""
    public var barkGroup = "Vela"
    public var larkEnabled = false
    public var larkWebhookUrl = ""
    public var notifyOnBlocked = true
    public var bridgeNotifyOnTurnComplete = true

    public private(set) var hasLoadedSettings = false
    public private(set) var isLoadingBridge = false
    public private(set) var loadBridgeError: String?
    public private(set) var isSavingBridge = false
    public private(set) var isTestingBridge = false
    public private(set) var bridgeStatusBanner: (text: String, isError: Bool)?

    private var loadedHostKey: String?
    private var loadGuard = GenerationGuard()

    public init() {}

    public func canWriteBridgeSettings(isConnected: Bool) -> Bool {
        isConnected && hasLoadedSettings && !isLoadingBridge
    }

    public func syncHostIdentity(_ hostKey: String?) {
        guard hostKey != loadedHostKey else { return }
        loadGuard.invalidate()
        loadedHostKey = hostKey
        hasLoadedSettings = false
        isLoadingBridge = false
        loadBridgeError = nil
        bridgeStatusBanner = nil
    }

    public func loadBridgeSettings(
        session: BridgeSessionModel,
        onSummaryChanged: (BridgeNotificationSettings) -> Void = { _ in }
    ) async {
        let hostKey = session.credentials?.baseURL.absoluteString
        syncHostIdentity(hostKey)
        guard session.connectionStatus.isConnected else { return }

        let token = loadGuard.current
        isLoadingBridge = true
        loadBridgeError = nil
        defer {
            if loadGuard.isCurrent(token) {
                isLoadingBridge = false
            }
        }
        do {
            let notif = try await session.getNotificationSettings()
            guard loadGuard.isCurrent(token) else { return }
            applyBridgeSettings(notif)
            hasLoadedSettings = true
            loadBridgeError = nil
            bridgeStatusBanner = nil
            onSummaryChanged(notif)
        } catch is CancellationError {
            return
        } catch {
            guard loadGuard.isCurrent(token) else { return }
            hasLoadedSettings = false
            loadBridgeError = error.localizedDescription
            bridgeStatusBanner = (error.localizedDescription, true)
        }
    }

    public func buildPatch() -> BridgeNotificationSettingsPatch {
        let trimmedBark = barkUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedGroup = barkGroup.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedLark = larkWebhookUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        return BridgeNotificationSettingsPatch(
            barkEnabled: barkEnabled,
            barkUrl: trimmedBark.isEmpty ? .clear : .set(trimmedBark),
            barkGroup: trimmedGroup.isEmpty ? .clear : .set(trimmedGroup),
            larkEnabled: larkEnabled,
            larkWebhookUrl: trimmedLark.isEmpty ? .clear : .set(trimmedLark),
            notifyOnBlocked: notifyOnBlocked,
            notifyOnTurnComplete: bridgeNotifyOnTurnComplete
        )
    }

    public func saveBridgeSettings(
        session: BridgeSessionModel,
        onSummaryChanged: (BridgeNotificationSettings) -> Void = { _ in }
    ) async {
        guard canWriteBridgeSettings(isConnected: session.connectionStatus.isConnected), !isSavingBridge else { return }
        let token = loadGuard.current
        isSavingBridge = true
        bridgeStatusBanner = nil
        defer {
            if loadGuard.isCurrent(token) {
                isSavingBridge = false
            }
        }
        do {
            let saved = try await session.saveNotificationSettings(buildPatch())
            guard loadGuard.isCurrent(token) else { return }
            applyBridgeSettings(saved)
            onSummaryChanged(saved)
            bridgeStatusBanner = (VelaL10n.tr("Notification settings saved."), false)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch is CancellationError {
            return
        } catch {
            guard loadGuard.isCurrent(token) else { return }
            bridgeStatusBanner = (error.localizedDescription, true)
        }
    }

    public func sendTestNotification(
        session: BridgeSessionModel,
        onSummaryChanged: (BridgeNotificationSettings) -> Void = { _ in }
    ) async {
        guard canWriteBridgeSettings(isConnected: session.connectionStatus.isConnected), !isTestingBridge else { return }
        let token = loadGuard.current
        isTestingBridge = true
        bridgeStatusBanner = nil
        defer {
            if loadGuard.isCurrent(token) {
                isTestingBridge = false
            }
        }
        do {
            let saved = try await session.saveNotificationSettings(buildPatch())
            guard loadGuard.isCurrent(token) else { return }
            applyBridgeSettings(saved)
            onSummaryChanged(saved)
            let result = try await session.testNotification(channel: .all)
            guard loadGuard.isCurrent(token) else { return }
            if result.ok {
                let channels = result.delivered.isEmpty
                    ? VelaL10n.tr("configured channels")
                    : result.delivered.map(\.rawValue).joined(separator: ", ")
                bridgeStatusBanner = (VelaL10n.tr("Test notification delivered via \(channels)."), false)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } else {
                let detail = result.errors.map { "\($0.channel): \($0.message)" }.joined(separator: "; ")
                bridgeStatusBanner = (detail.isEmpty ? VelaL10n.tr("No notification channel enabled.") : detail, true)
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        } catch is CancellationError {
            return
        } catch {
            guard loadGuard.isCurrent(token) else { return }
            bridgeStatusBanner = (error.localizedDescription, true)
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func applyBridgeSettings(_ settings: BridgeNotificationSettings) {
        barkEnabled = settings.barkEnabled
        barkUrl = settings.barkUrl ?? ""
        barkGroup = settings.barkGroup ?? ""
        larkEnabled = settings.larkEnabled
        larkWebhookUrl = settings.larkWebhookUrl ?? ""
        notifyOnBlocked = settings.notifyOnBlocked
        bridgeNotifyOnTurnComplete = settings.notifyOnTurnComplete
    }
}

/// Bridge Webhook Notifications (`Bark` & `Lark` via `scope: "bridge"`) and Herdr settings
/// (`bypassPermissionsByDefault`, `notifyOnTurnComplete`, muted terminals/spaces via `scope: "herdr"`).
struct SettingsNotificationsView: View {
    @Bindable var session: BridgeSessionModel
    let onSummaryChanged: (BridgeNotificationSettings) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var controller = NotificationSettingsController()

    // Herdr Core Settings
    @State private var herdrSettings: HerdrSettings = .defaults
    @State private var isLoadingHerdr = false
    @State private var herdrError: String?

    private var connectionTaskKey: String {
        let host = session.credentials?.baseURL.absoluteString ?? ""
        let connected = session.connectionStatus.isConnected ? 1 : 0
        return "\(host)::\(connected)"
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let canWriteBridge = controller.canWriteBridgeSettings(isConnected: session.connectionStatus.isConnected)

        Form {
            Section {
                if controller.isLoadingBridge && !controller.hasLoadedSettings {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(VelaL10n.r("Loading notification settings…"))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    }
                } else if !controller.hasLoadedSettings, let loadErr = controller.loadBridgeError {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                            Text(loadErr)
                                .font(.caption.weight(.medium))
                        }
                        .foregroundStyle(colors.blocked)

                        Button {
                            Task {
                                await controller.loadBridgeSettings(
                                    session: session,
                                    onSummaryChanged: onSummaryChanged
                                )
                            }
                        } label: {
                            Label(VelaL10n.r("Retry Load"), systemImage: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .disabled(!session.connectionStatus.isConnected)
                        .accessibilityIdentifier("retryLoadNotificationsButton")
                    }
                    .padding(.vertical, 2)
                }

                Toggle(VelaL10n.r("Enable Bark Push"), isOn: $controller.barkEnabled)
                    .disabled(!canWriteBridge)
                    .accessibilityIdentifier("barkEnabledToggle")

                TextField(VelaL10n.r("Bark URL (https://api.day.app/<key>)"), text: $controller.barkUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .disabled(!canWriteBridge)
                    .accessibilityIdentifier("barkUrlInput")

                TextField(VelaL10n.r("Bark Group (optional)"), text: $controller.barkGroup)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.footnote)
                    .disabled(!canWriteBridge)

                Toggle(VelaL10n.r("Enable Lark Webhook"), isOn: $controller.larkEnabled)
                    .disabled(!canWriteBridge)
                    .accessibilityIdentifier("larkEnabledToggle")

                TextField(VelaL10n.r("Lark Webhook URL"), text: $controller.larkWebhookUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .disabled(!canWriteBridge)
                    .accessibilityIdentifier("larkWebhookUrlInput")

                Toggle(VelaL10n.r("Alert when Agent is Blocked"), isOn: $controller.notifyOnBlocked)
                    .disabled(!canWriteBridge)
                Toggle(VelaL10n.r("Alert on Turn Complete"), isOn: $controller.bridgeNotifyOnTurnComplete)
                    .disabled(!canWriteBridge)

                HStack(spacing: 10) {
                    Button {
                        Task {
                            await controller.saveBridgeSettings(
                                session: session,
                                onSummaryChanged: onSummaryChanged
                            )
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if controller.isSavingBridge { ProgressView().controlSize(.mini) }
                            Text(VelaL10n.r("Save"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(colors.prominentFill)
                    .foregroundStyle(canWriteBridge ? colors.onProminent : colors.inkTertiary)
                    .disabled(controller.isSavingBridge || !canWriteBridge)
                    .accessibilityIdentifier("saveNotificationsButton")

                    Button {
                        Task {
                            await controller.sendTestNotification(
                                session: session,
                                onSummaryChanged: onSummaryChanged
                            )
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if controller.isTestingBridge { ProgressView().controlSize(.mini) }
                            Text(VelaL10n.r("Send Test"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(controller.isTestingBridge || !canWriteBridge)
                    .accessibilityIdentifier("sendTestNotificationButton")
                }
                .padding(.vertical, 4)

                if controller.hasLoadedSettings, let banner = controller.bridgeStatusBanner {
                    HStack(spacing: 6) {
                        Image(systemName: banner.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        Text(banner.text)
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(banner.isError ? colors.blocked : colors.live)
                    .accessibilityIdentifier("notificationFeedbackBanner")
                }
            } header: {
                Text(VelaL10n.r("Push Webhooks (Bark / Lark)"))
            } footer: {
                Text(VelaL10n.r("Optional push alerts sent directly from your Host Bridge with clickable vela://terminal/<addr> deep links."))
            }

            Section {
                Toggle(
                    VelaL10n.r("Bypass Permissions by Default"),
                    isOn: Binding(
                        get: { herdrSettings.bypassPermissionsByDefault },
                        set: { value in
                            let previous = herdrSettings
                            herdrSettings.bypassPermissionsByDefault = value
                            Task {
                                await updateHerdrSettings(
                                    HerdrSettingsPatch(bypassPermissionsByDefault: value),
                                    rollbackTo: previous
                                )
                            }
                        }
                    )
                )
                .accessibilityIdentifier("herdrBypassToggle")

                Toggle(
                    VelaL10n.r("Herdr Turn-Complete Alerts"),
                    isOn: Binding(
                        get: { herdrSettings.notifyOnTurnComplete },
                        set: { value in
                            let previous = herdrSettings
                            herdrSettings.notifyOnTurnComplete = value
                            Task {
                                await updateHerdrSettings(
                                    HerdrSettingsPatch(notifyOnTurnComplete: value),
                                    rollbackTo: previous
                                )
                            }
                        }
                    )
                )
                .accessibilityIdentifier("herdrNotifyTurnCompleteToggle")

                if let herdrError {
                    Text(herdrError)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.blocked)
                }
            } header: {
                Text(VelaL10n.r("Herdr Agent Defaults"))
            }

            Section(VelaL10n.r("Muted Agents (\(herdrSettings.mutedTerminals.count))")) {
                if herdrSettings.mutedTerminals.isEmpty {
                    Text(VelaL10n.r("No muted agents."))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    ForEach(herdrSettings.mutedTerminals, id: \.self) { address in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(terminalLabel(for: address))
                                    .font(.subheadline.weight(.medium))
                                Text(address)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            Spacer()
                            Button(VelaL10n.r("Unmute")) {
                                let previous = herdrSettings
                                let updated = herdrSettings.mutedTerminals.filter { $0 != address }
                                herdrSettings.mutedTerminals = updated
                                Task {
                                    await updateHerdrSettings(
                                        HerdrSettingsPatch(mutedTerminals: updated),
                                        rollbackTo: previous
                                    )
                                }
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("unmuteTerminal_\(address)")
                        }
                    }
                }
            }

            Section(VelaL10n.r("Muted Spaces (\(herdrSettings.mutedSpaces.count))")) {
                if herdrSettings.mutedSpaces.isEmpty {
                    Text(VelaL10n.r("No muted spaces."))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    ForEach(herdrSettings.mutedSpaces, id: \.self) { spaceKey in
                        HStack {
                            Text(spaceLabel(for: spaceKey))
                                .font(.subheadline.weight(.medium))
                            Spacer()
                            Button(VelaL10n.r("Unmute")) {
                                let previous = herdrSettings
                                let updated = herdrSettings.mutedSpaces.filter { $0 != spaceKey }
                                herdrSettings.mutedSpaces = updated
                                Task {
                                    await updateHerdrSettings(
                                        HerdrSettingsPatch(mutedSpaces: updated),
                                        rollbackTo: previous
                                    )
                                }
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("unmuteSpace_\(spaceKey)")
                        }
                    }
                }
            }
        }
        .navigationTitle(VelaL10n.r("Notifications & Herdr"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: connectionTaskKey) {
            controller.syncHostIdentity(session.credentials?.baseURL.absoluteString)
            guard session.connectionStatus.isConnected else { return }
            if !controller.hasLoadedSettings {
                await controller.loadBridgeSettings(session: session, onSummaryChanged: onSummaryChanged)
            }
            await loadHerdrSettings()
        }
    }

    private func loadHerdrSettings() async {
        guard session.connectionStatus.isConnected else { return }
        isLoadingHerdr = true
        defer { isLoadingHerdr = false }
        do {
            herdrSettings = try await session.getHerdrSettings()
            herdrError = nil
        } catch is CancellationError {
            return
        } catch {
            herdrError = error.localizedDescription
        }
    }

    private func updateHerdrSettings(_ patch: HerdrSettingsPatch, rollbackTo previous: HerdrSettings) async {
        do {
            herdrSettings = try await session.saveHerdrSettings(patch)
            herdrError = nil
        } catch {
            herdrSettings = previous
            herdrError = error.localizedDescription
        }
    }

    private func terminalLabel(for address: String) -> String {
        if let terminal = session.terminal(for: address) {
            return HerdrSidebarQueries.displayTitle(for: terminal, in: session.snapshot)
        }
        return address
    }

    private func spaceLabel(for key: String) -> String {
        if let snapshot = session.snapshot {
            let tree = HerdrSidebarQueries.tree(from: snapshot)
            for group in tree.machines {
                if let space = group.spaces.first(where: { $0.key == key }) {
                    if let machine = group.machine, !machine.isEmpty {
                        return "\(machine) · \(space.name)"
                    }
                    return space.name
                }
            }
        }
        return key
    }
}
#endif
