#if os(iOS)
import SwiftUI
import VelaProtocol

/// Full-screen Vela iOS 26 Native Remote Screen Control view (0 WKWebView).
/// Assembles `ScreenTouchStageView`, top Liquid Glass bar, `ScreenWindowOrb`,
/// collapsible `ScreenQuickRow`, live performance HUD, clipboard toast, and Unlock prompt.
public struct ScreenLiveView: View {
    @Bindable private var model: ScreenLiveModel
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isTopBarVisible = true
    @State private var isKeyboardVisible = false
    @State private var isPrivacyInfoPresented = false

    public init(model: ScreenLiveModel) {
        self.model = model
    }

    public var body: some View {
        GeometryReader { geo in
            ZStack {
                ScreenTouchStageView(model: model, isKeyboardVisible: isKeyboardVisible)
                    .ignoresSafeArea()

                if model.windowsSupported && model.activeWindow == nil && model.hasPicture {
                    ScreenWindowOrb(
                        model: model,
                        bounds: CGRect(origin: .zero, size: geo.size)
                    )
                }

                VStack(spacing: 8) {
                    topChrome
                    hudAndToasts
                    Spacer(minLength: 0)
                    bottomChrome
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
                .padding(.bottom, 8)
            }
            .background(Color.black.ignoresSafeArea())
            .animation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.08), value: isTopBarVisible)
            .animation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.08), value: model.isQuickRowVisible)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: model.isUnlockPromptPresented)
        }
        .statusBarHidden(true)
        .sheet(isPresented: $model.isWindowPickerPresented) {
            ScreenWindowPickerSheet(model: model)
        }
        .alert(
            VelaL10n.r("Privacy Screen Unavailable", locale: locale),
            isPresented: $isPrivacyInfoPresented
        ) {
            Button(VelaL10n.r("OK", locale: locale)) {}
        } message: {
            Text(
                verbatim: model.privacyScreen.reason
                    ?? VelaL10n.tr("This Mac does not currently support privacy curtain exclusion.", locale: locale)
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenLiveView")
    }

    @ViewBuilder
    private var topChrome: some View {
        if isTopBarVisible {
            VStack(spacing: 4) {
                ScreenTopControlBar(model: model, isPrivacyInfoPresented: $isPrivacyInfoPresented)
                Button {
                    isTopBarVisible = false
                } label: {
                    Capsule()
                        .fill(Color.white.opacity(0.32))
                        .frame(width: 36, height: 4)
                        .padding(.vertical, 4)
                        .padding(.horizontal, 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(VelaL10n.r("Hide top bar", locale: locale))
                .accessibilityIdentifier("remoteScreenHideTopBar")
            }
        } else {
            HStack {
                Spacer()
                Button {
                    isTopBarVisible = true
                } label: {
                    HStack(spacing: 6) {
                        VelaStatusDot(state: model.transportStatus.isConnected ? .live : .running, size: 6)
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(ScreenGlassTokens.colors.ink)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
                .screenGlassCapsule(interactive: true)
                .accessibilityLabel(VelaL10n.r("Show top bar", locale: locale))
                .accessibilityIdentifier("remoteScreenShowTopBar")
                Spacer()
            }
        }
    }

    private var hudAndToasts: some View {
        HStack(spacing: 8) {
            if model.isHudVisible {
                HStack(spacing: 6) {
                    Text(verbatim: model.hudSummaryText)
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(ScreenGlassTokens.colors.inkSecondary)
                    Text(verbatim: "·")
                        .font(.caption2)
                        .foregroundStyle(ScreenGlassTokens.colors.inkTertiary)
                    Text(verbatim: model.touchMode.localizedTitle(locale: locale))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(ScreenGlassTokens.colors.ink)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .screenGlassCapsule()
                .accessibilityIdentifier("remoteScreenPerformanceHud")
            }

            if model.clipboardNoticeVisible {
                HStack(spacing: 5) {
                    Image(systemName: "doc.on.clipboard")
                        .font(.caption2.weight(.semibold))
                    Text(VelaL10n.r("Clipboard synced", locale: locale))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(ScreenGlassTokens.colors.live)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .screenGlassCapsule()
                .accessibilityIdentifier("remoteScreenClipboardToast")
            }

            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private var bottomChrome: some View {
        if model.isUnlockPromptPresented {
            ScreenUnlockPromptCard(model: model)
        }

        if model.isQuickRowVisible {
            ScreenQuickRow(
                model: model,
                isKeyboardVisible: $isKeyboardVisible,
                onCollapse: { model.isQuickRowVisible = false }
            )
        } else {
            HStack {
                Spacer()
                Button {
                    model.isQuickRowVisible = true
                } label: {
                    Image(systemName: "keyboard")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ScreenGlassTokens.colors.ink)
                        .frame(width: 40, height: 40)
                }
                .buttonStyle(.plain)
                .screenGlassSurface(Circle(), interactive: true)
                .accessibilityLabel(VelaL10n.r("Show shortcut bar", locale: locale))
                .accessibilityIdentifier("remoteScreenQuickRowExpandButton")
            }
        }
    }
}
#endif
