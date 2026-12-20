#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Bridge Webhook Notifications (`Bark` & `Lark` via `scope: "bridge"`) and Herdr settings
/// (`bypassPermissionsByDefault`, `notifyOnTurnComplete`, muted terminals/spaces via `scope: "herdr"`).
struct SettingsNotificationsView: View {
    @Bindable var session: BridgeSessionModel
    let onSummaryChanged: (BridgeNotificationSettings) -> Void

    @Environment(\.colorScheme) private var colorScheme

    // Bridge Webhook Notification Settings (3A)
    @State private var barkEnabled = false
    @State private var barkUrl = ""
    @State private var barkGroup = "Vela"
    @State private var larkEnabled = false
    @State private var larkWebhookUrl = ""
    @State private var notifyOnBlocked = true
    @State private var bridgeNotifyOnTurnComplete = true

    @State private var isLoadingBridge = false
    @State private var isSavingBridge = false
    @State private var isTestingBridge = false
    @State private var bridgeStatusBanner: (text: String, isError: Bool)?

    // Herdr Core Settings
    @State private var herdrSettings: HerdrSettings = .defaults
    @State private var isLoadingHerdr = false
    @State private var herdrError: String?

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        Form {
            Section {
                Toggle("Enable Bark Push", isOn: $barkEnabled)
                    .accessibilityIdentifier("barkEnabledToggle")

                TextField("Bark URL (https://api.day.app/<key>)", text: $barkUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .accessibilityIdentifier("barkUrlInput")

                TextField("Bark Group (optional)", text: $barkGroup)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.footnote)

                Toggle("Enable Lark Webhook", isOn: $larkEnabled)
                    .accessibilityIdentifier("larkEnabledToggle")

                TextField("Lark Webhook URL", text: $larkWebhookUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .accessibilityIdentifier("larkWebhookUrlInput")

                Toggle("Alert when Agent is Blocked", isOn: $notifyOnBlocked)
                Toggle("Alert on Turn Complete", isOn: $bridgeNotifyOnTurnComplete)

                HStack(spacing: 10) {
                    Button {
                        Task { await saveBridgeSettings() }
                    } label: {
                        HStack(spacing: 6) {
                            if isSavingBridge { ProgressView().controlSize(.mini) }
                            Text("Save")
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(colors.prominentFill)
                    .foregroundStyle(session.connectionStatus.isConnected ? colors.onProminent : colors.inkTertiary)
                    .disabled(isSavingBridge || !session.connectionStatus.isConnected)
                    .accessibilityIdentifier("saveNotificationsButton")

                    Button {
                        Task { await sendTestNotification() }
                    } label: {
                        HStack(spacing: 6) {
                            if isTestingBridge { ProgressView().controlSize(.mini) }
                            Text("Send Test")
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(isTestingBridge || !session.connectionStatus.isConnected)
                    .accessibilityIdentifier("sendTestNotificationButton")
                }
                .padding(.vertical, 4)

                if let banner = bridgeStatusBanner {
                    HStack(spacing: 6) {
                        Image(systemName: banner.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        Text(banner.text)
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(banner.isError ? colors.blocked : colors.live)
                    .accessibilityIdentifier("notificationFeedbackBanner")
                }
            } header: {
                Text("Push Webhooks (Bark / Lark)")
            } footer: {
                Text("Optional push alerts sent directly from your Host Bridge with clickable vela://terminal/<addr> deep links.")
            }

            Section {
                Toggle(
                    "Bypass Permissions by Default",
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
                    "Herdr Turn-Complete Alerts",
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
                Text("Herdr Agent Defaults")
            }

            Section("Muted Agents (\(herdrSettings.mutedTerminals.count))") {
                if herdrSettings.mutedTerminals.isEmpty {
                    Text("No muted agents.")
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
                            Button("Unmute") {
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

            Section("Muted Spaces (\(herdrSettings.mutedSpaces.count))") {
                if herdrSettings.mutedSpaces.isEmpty {
                    Text("No muted spaces.")
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    ForEach(herdrSettings.mutedSpaces, id: \.self) { spaceKey in
                        HStack {
                            Text(spaceLabel(for: spaceKey))
                                .font(.subheadline.weight(.medium))
                            Spacer()
                            Button("Unmute") {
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
        .navigationTitle("Notifications & Herdr")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await loadAll()
        }
    }

    private func loadAll() async {
        guard session.connectionStatus.isConnected else { return }
        isLoadingBridge = true
        isLoadingHerdr = true
        defer {
            isLoadingBridge = false
            isLoadingHerdr = false
        }

        do {
            let notif = try await session.getNotificationSettings()
            applyBridgeSettings(notif)
            onSummaryChanged(notif)
        } catch is CancellationError {
            return
        } catch {
            bridgeStatusBanner = (error.localizedDescription, true)
        }

        do {
            herdrSettings = try await session.getHerdrSettings()
            herdrError = nil
        } catch is CancellationError {
            return
        } catch {
            herdrError = error.localizedDescription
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

    private func buildPatch() -> BridgeNotificationSettingsPatch {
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

    private func saveBridgeSettings() async {
        isSavingBridge = true
        bridgeStatusBanner = nil
        defer { isSavingBridge = false }
        do {
            let saved = try await session.saveNotificationSettings(buildPatch())
            applyBridgeSettings(saved)
            onSummaryChanged(saved)
            bridgeStatusBanner = ("Notification settings saved.", false)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            bridgeStatusBanner = (error.localizedDescription, true)
        }
    }

    private func sendTestNotification() async {
        isTestingBridge = true
        bridgeStatusBanner = nil
        defer { isTestingBridge = false }
        do {
            let saved = try await session.saveNotificationSettings(buildPatch())
            applyBridgeSettings(saved)
            onSummaryChanged(saved)
            let result = try await session.testNotification(channel: .all)
            if result.ok {
                let channels = result.delivered.isEmpty ? "configured channels" : result.delivered.joined(separator: ", ")
                bridgeStatusBanner = ("Test notification delivered via \(channels).", false)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } else {
                let detail = result.errors.map { "\($0.channel): \($0.message)" }.joined(separator: "; ")
                bridgeStatusBanner = (detail.isEmpty ? "No notification channel enabled." : detail, true)
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        } catch {
            bridgeStatusBanner = (error.localizedDescription, true)
            UINotificationFeedbackGenerator().notificationOccurred(.error)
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
            return HerdrTerminalClassifier.displayTitle(terminal, snapshot: session.snapshot)
        }
        return address
    }

    private func spaceLabel(for key: String) -> String {
        if let snapshot = session.snapshot {
            let model = HerdrSidebarBuilder.buildSidebarModel(from: snapshot)
            for group in model.machines {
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
