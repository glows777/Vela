#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Top Liquid Glass Control Bar

/// Compact iOS 26 Liquid Glass top bar for Remote Screen Control.
struct ScreenTopControlBar: View {
    @Bindable var model: ScreenLiveModel
    @Binding var isPrivacyInfoPresented: Bool
    @Environment(\.locale) private var locale

    private var colors: VelaMonoColors { ScreenGlassTokens.colors }

    var body: some View {
        HStack(spacing: 6) {
            hostBadge
            Spacer(minLength: 2)
            controlCluster
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .screenGlassCapsule()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenTopBar")
    }

    private var hostBadge: some View {
        Button {
            UISelectionFeedbackGenerator().selectionChanged()
            model.isHudVisible.toggle()
        } label: {
            HStack(spacing: 7) {
                VelaStatusDot(state: signalState, size: 7)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: model.hostDisplayName.isEmpty ? "Host" : model.hostDisplayName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if let win = model.activeWindow {
                        Text(verbatim: win.app)
                            .font(.caption2)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Toggle performance HUD", locale: locale))
        .accessibilityIdentifier("remoteScreenHudToggle")
    }

    private var controlCluster: some View {
        let iconSide: CGFloat = model.displays.count > 1 ? 28 : 30
        return HStack(spacing: 1) {
            if model.displays.count > 1 {
                displayMenu(side: iconSide)
            }

            if model.windowsSupported {
                ScreenGlassIconButton(
                    systemImage: "macwindow.on.rectangle",
                    accessibilityLabel: VelaL10n.r("Windows", locale: locale),
                    accessibilityId: "remoteScreenWindowsButton",
                    isActive: model.activeWindow != nil,
                    size: iconSide
                ) {
                    model.isWindowPickerPresented = true
                }
            }

            ScreenGlassIconButton(
                systemImage: model.touchMode == .trackpad ? "cursorarrow" : "hand.point.up.left",
                accessibilityLabel: model.touchMode == .trackpad
                    ? VelaL10n.r("Switch to Direct Touch", locale: locale)
                    : VelaL10n.r("Switch to Trackpad", locale: locale),
                accessibilityId: "remoteScreenTouchModeButton",
                isActive: model.touchMode == .direct,
                size: iconSide
            ) {
                model.touchMode = model.touchMode == .trackpad ? .direct : .trackpad
            }

            ScreenGlassIconButton(
                systemImage: "iphone.gen3",
                accessibilityLabel: VelaL10n.r("Fit to Phone", locale: locale),
                accessibilityId: "remoteScreenFitPhoneButton",
                tint: model.fitToPhoneEnabled && model.phoneDisplay.active ? colors.live : colors.ink,
                isActive: model.fitToPhoneEnabled,
                isDisabled: !model.phoneDisplay.supported,
                size: iconSide
            ) {
                model.toggleFitToPhone()
            }

            privacyButton(side: iconSide)

            ScreenGlassIconButton(
                systemImage: model.isLocked ? "lock.fill" : "lock.open",
                accessibilityLabel: model.isLocked
                    ? VelaL10n.r("Unlock remote Mac", locale: locale)
                    : VelaL10n.r("Lock remote Mac", locale: locale),
                accessibilityId: "remoteScreenLockButton",
                tint: model.isLocked ? colors.blocked : colors.ink,
                isActive: model.isLocked,
                size: iconSide
            ) {
                if model.isLocked {
                    model.isUnlockPromptPresented = true
                } else {
                    model.lockHost()
                }
            }

            optionsMenu(side: iconSide)

            ScreenGlassIconButton(
                systemImage: "pip.enter",
                accessibilityLabel: VelaL10n.r("Minimize to floating bar", locale: locale),
                accessibilityId: "remoteScreenMinimizeButton",
                size: iconSide
            ) {
                model.minimizeToPiP()
            }

            ScreenGlassIconButton(
                systemImage: "xmark",
                accessibilityLabel: VelaL10n.r("Disconnect remote screen", locale: locale),
                accessibilityId: "remoteScreenDisconnectButton",
                tint: colors.blocked,
                size: iconSide
            ) {
                model.disconnectAndDismiss()
            }
        }
    }

    private func privacyButton(side: CGFloat) -> some View {
        let supported = model.privacyScreen.supported && model.privacyScreen.state != .unsupported
        let isOn = model.privacyScreen.state == .on || model.privacyScreen.state == .proving
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if supported {
                model.togglePrivacyScreen()
            } else {
                isPrivacyInfoPresented = true
            }
        } label: {
            Image(systemName: isOn ? "eye.slash.fill" : "eye.slash")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(!supported ? colors.inkTertiary : (isOn ? colors.live : colors.ink))
                .frame(width: side, height: side)
                .background(isOn ? Color.white.opacity(0.2) : .clear, in: Circle())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Privacy Screen", locale: locale))
        .accessibilityIdentifier("remoteScreenPrivacyButton")
    }

    private func displayMenu(side: CGFloat) -> some View {
        Menu {
            ForEach(model.displays, id: \.id) { display in
                Button {
                    model.selectDisplay(display.id)
                } label: {
                    let title = "\(display.name) (\(display.width)×\(display.height))"
                    if model.activeDisplayId == display.id {
                        Label { Text(verbatim: title) } icon: { Image(systemName: "checkmark") }
                    } else {
                        Text(verbatim: title)
                    }
                }
            }
        } label: {
            Image(systemName: "display.2")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(colors.ink)
                .frame(width: side, height: side)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(VelaL10n.r("Select display", locale: locale))
        .accessibilityIdentifier("remoteScreenDisplayMenu")
    }

    private func optionsMenu(side: CGFloat) -> some View {
        Menu {
            Section(VelaL10n.r("Video Quality", locale: locale)) {
                ForEach(ScreenQualityTier.allCases) { tier in
                    Button {
                        model.qualityTier = tier
                    } label: {
                        let subtitle = "\(tier.localizedTitle(locale: locale)) · \(tier.specSummary)"
                        if model.qualityTier == tier {
                            Label { Text(verbatim: subtitle) } icon: { Image(systemName: "checkmark") }
                        } else {
                            Text(verbatim: subtitle)
                        }
                    }
                }
                Toggle(isOn: $model.qualityHold) {
                    Text(VelaL10n.r("Hold Resolution (Prioritize Sharpness)", locale: locale))
                }
            }

            Section(VelaL10n.r("Audio & View", locale: locale)) {
                Toggle(isOn: $model.isAudioMuted) {
                    Label(
                        VelaL10n.r("Mute Remote Audio", locale: locale),
                        systemImage: model.isAudioMuted ? "speaker.slash" : "speaker.wave.2"
                    )
                }
                .disabled(!model.audioSupported)

                Toggle(isOn: $model.isHudVisible) {
                    Label(VelaL10n.r("Performance HUD", locale: locale), systemImage: "gauge.with.dots.needle.33percent")
                }

                if model.viewport.isZoomed {
                    Button {
                        model.resetZoom()
                    } label: {
                        Label(VelaL10n.r("Reset Zoom", locale: locale), systemImage: "arrow.up.left.and.arrow.down.right")
                    }
                }
            }
        } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(colors.ink)
                .frame(width: side, height: side)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(VelaL10n.r("Stream options", locale: locale))
        .accessibilityIdentifier("remoteScreenOptionsMenu")
    }

    private var signalState: VelaSignalState {
        if model.isLocked { return .blocked }
        switch model.transportStatus {
        case .connected: return .live
        case .connecting, .reconnecting: return .running
        case .failed: return .blocked
        case .disconnected: return .idle
        }
    }
}

// MARK: - One-Shot In-Memory Unlock Modal Card

/// Remote Mac unlock prompt: holds password strictly in transient `@State`, sends once via
/// `model.unlock(password:)`, and clears immediately on submit, error, or dismiss.
struct ScreenUnlockPromptCard: View {
    @Bindable var model: ScreenLiveModel
    @Environment(\.locale) private var locale
    @State private var password = ""
    @FocusState private var isPasswordFocused: Bool

    private var isUnlocking: Bool { model.unlockState == .unlocking }

    private var errorMessage: String? {
        if case .failed(let message) = model.unlockState { return message }
        return nil
    }

    var body: some View {
        let colors = ScreenGlassTokens.colors

        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "lock.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.blocked)
                VStack(alignment: .leading, spacing: 2) {
                    Text(VelaL10n.r("Remote Mac is locked", locale: locale))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    if let errorMessage {
                        Text(verbatim: errorMessage)
                            .font(.caption)
                            .foregroundStyle(colors.blocked)
                    } else {
                        Text(VelaL10n.r("Password is sent once in memory and never stored.", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
                Spacer(minLength: 0)
                ScreenGlassIconButton(
                    systemImage: "xmark",
                    accessibilityLabel: VelaL10n.r("Close", locale: locale),
                    accessibilityId: "remoteScreenUnlockDismiss",
                    size: 28
                ) {
                    password = ""
                    model.isUnlockPromptPresented = false
                }
            }

            HStack(spacing: 8) {
                SecureField(VelaL10n.r("Login password", locale: locale), text: $password)
                    .textContentType(.none)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.go)
                    .focused($isPasswordFocused)
                    .disabled(isUnlocking)
                    .onSubmit(submitPassword)
                    .padding(.horizontal, 12)
                    .frame(height: 40)
                    .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("remoteScreenUnlockField")

                Button(action: submitPassword) {
                    Group {
                        if isUnlocking {
                            ProgressView().tint(colors.onProminent)
                        } else {
                            Image(systemName: "arrow.right")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(colors.onProminent)
                        }
                    }
                    .frame(width: 40, height: 40)
                    .background(colors.prominentFill, in: Circle())
                    .opacity(password.isEmpty || isUnlocking ? 0.45 : 1)
                }
                .buttonStyle(.plain)
                .disabled(password.isEmpty || isUnlocking)
                .accessibilityLabel(VelaL10n.r("Unlock", locale: locale))
                .accessibilityIdentifier("remoteScreenUnlockSubmit")
            }
        }
        .padding(16)
        .screenGlassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .frame(maxWidth: 420)
        .onChange(of: model.unlockState) { _, next in
            if case .failed = next {
                password = ""
            }
        }
        .onDisappear {
            password = ""
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenUnlockCard")
    }

    private func submitPassword() {
        guard !password.isEmpty, !isUnlocking else { return }
        let oneShot = password
        password = ""
        isPasswordFocused = false
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        model.unlock(password: oneShot)
    }
}

// MARK: - Compact Floating Live PiP Capsule (Mounted in VelaRootView)

/// Compact floating Liquid Glass Live capsule hovering above the TabBar when minimized,
/// letting the user jump back to chats while keeping the remote desktop session warm.
public struct ScreenFloatingPiPBar: View {
    @Bindable private var model: ScreenLiveModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(model: ScreenLiveModel) {
        self.model = model
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 10) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                model.restoreFromPiP()
            } label: {
                HStack(spacing: 8) {
                    VelaStatusDot(state: model.transportStatus.isConnected ? .live : .running, size: 8)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: model.hostDisplayName.isEmpty ? "Remote Screen" : model.hostDisplayName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        Text(verbatim: model.hudSummaryText)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Text(VelaL10n.r("Resume", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(colors.surfaceSubtle, in: Capsule())
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Resume remote screen", locale: locale))
            .accessibilityIdentifier("remoteScreenPiPResume")

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                model.disconnectAndDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.blocked)
                    .frame(width: 28, height: 28)
                    .background(colors.blockedSoft, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Disconnect remote screen", locale: locale))
            .accessibilityIdentifier("remoteScreenPiPDisconnect")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .velaGlassCapsule(interactive: true)
        .shadow(color: Color.black.opacity(0.16), radius: 14, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenFloatingPiP")
    }
}
#endif
