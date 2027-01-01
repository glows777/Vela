#if os(iOS)
import SwiftUI
import VelaProtocol

/// Shared outer conversation chrome shell unifying the vertical slot layout
/// (optional top bar/banner + scrollable stream + docked bottom chrome) across
/// Herdr `ChatStageView`, `ProjectMessageStreamView`, and `ProjectThreadDetailView`.
struct ConversationChromeShell<TopBar: View, Stream: View, BottomDock: View>: View {
    @ViewBuilder let topBar: () -> TopBar
    @ViewBuilder let stream: () -> Stream
    @ViewBuilder let bottomDock: () -> BottomDock

    @Environment(\.colorScheme) private var colorScheme

    init(
        @ViewBuilder topBar: @escaping () -> TopBar = { EmptyView() },
        @ViewBuilder stream: @escaping () -> Stream,
        @ViewBuilder bottomDock: @escaping () -> BottomDock = { EmptyView() }
    ) {
        self.topBar = topBar
        self.stream = stream
        self.bottomDock = bottomDock
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(spacing: 0) {
            topBar()
            stream()
            bottomDock()
        }
        .background(colors.canvas)
    }
}

/// Shared bottom docked stack container (`padding(.horizontal, 12)`, `top: 6`, `bottom: 10`)
/// wrapping approval cards, status banners, queue bar, and composer across Herdr & Projects.
struct ConversationBottomDock<Content: View>: View {
    var spacing: CGFloat = 8
    @ViewBuilder let content: () -> Content

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(spacing: spacing) {
            content()
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(colors.canvas)
    }
}

/// Shared top-of-stream `"Load earlier messages"` capsule pill used by both Herdr
/// transcript pagination (`ChatStageView` / `ProjectThreadDetailView`) and Projects v3
/// message log pagination (`ProjectMessageStreamView`).
struct ConversationLoadEarlierPill: View {
    let isLoading: Bool
    var showArrowIcon: Bool = true
    var loadingLabel: LocalizedStringResource? = nil
    var useStrongBorder: Bool = false
    var accessibilityId: String = "loadEarlierButton"
    let onTap: () -> Void
    var onAppearAutoLoad: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        HStack {
            Spacer()
            Button(action: onTap) {
                HStack(spacing: 6) {
                    if isLoading {
                        ProgressView().controlSize(.mini)
                    } else if showArrowIcon {
                        Image(systemName: "arrow.up.circle")
                            .font(.caption.weight(.semibold))
                    }
                    Text(
                        isLoading
                            ? (loadingLabel ?? VelaL10n.r("Loading earlier…", locale: locale))
                            : VelaL10n.r("Load earlier messages", locale: locale)
                    )
                    .font(.caption.weight(.semibold))
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .velaCapsulePill(
                    fill: colors.surface,
                    border: useStrongBorder ? colors.hairlineStrong : colors.hairline
                )
            }
            .buttonStyle(.plain)
            .disabled(isLoading)
            .accessibilityIdentifier(accessibilityId)
            .onAppear {
                onAppearAutoLoad?()
            }
            Spacer()
        }
    }
}

/// Shared quiet centered hairline divider for completed work durations (`Worked <duration>`).
struct ConversationWorkedDivider: View {
    let durationMs: Int
    var accessibilityId: String = "projectTurnStatus_completed"

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let durText = ConversationChromePolicy.formatElapsed(durationMs)
        HStack(spacing: 8) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
            Text(VelaL10n.r("Worked \(durText)", locale: locale))
                .font(.caption2.monospaced())
                .monospacedDigit()
                .foregroundStyle(colors.inkTertiary)
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
        .accessibilityIdentifier(accessibilityId)
    }
}

/// Shared approval banner slot rendering an optional `409` optimistic-lock conflict notice,
/// optional version badge (`vN`), and `ChatApprovalCardView` across Herdr & Projects.
struct ConversationApprovalBannerSlot: View {
    var conflictNotice: String? = nil
    var version: Int? = nil
    let snapshot: HerdrApprovalSnapshot?
    let isResolving: Bool
    let errorMessage: String?
    var onDismissConflict: (() -> Void)? = nil
    let onAction: (HerdrApprovalAction) -> Void
    let onOpenTerminal: () -> Void
    let onRefresh: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if let conflictNotice, let onDismissConflict {
            VelaErrorBanner(
                message: conflictNotice,
                layout: .compactCard,
                showDot: false,
                leadingSystemImage: "exclamationmark.triangle.fill",
                onDismiss: onDismissConflict
            )
            .accessibilityIdentifier("threadApprovalConflictBanner")
        }

        if let snapshot {
            VStack(alignment: .trailing, spacing: 4) {
                if let version {
                    Text(verbatim: "v\(version)")
                        .font(.caption2.monospaced().weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkTertiary)
                        .padding(.horizontal, 6)
                }

                ChatApprovalCardView(
                    snapshot: snapshot,
                    isResolving: isResolving,
                    errorMessage: errorMessage,
                    onAction: onAction,
                    onOpenTerminal: onOpenTerminal,
                    onRefresh: onRefresh
                )
            }
        }
    }
}

extension View {
    /// Shared conversation detail navigation chrome (canvas fill, inline nav bar,
    /// hidden tab bar, principal title slot, and trailing toolbar controls) used by
    /// `AgentDetailShellView` and `ProjectMainView`.
    func velaConversationNavigationChrome<Principal: View, Trailing: View>(
        colors: VelaMonoColors,
        @ViewBuilder principal: @escaping () -> Principal,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) -> some View {
        self
            .background(colors.canvas.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    principal()
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    trailing()
                }
            }
    }
}
#endif
