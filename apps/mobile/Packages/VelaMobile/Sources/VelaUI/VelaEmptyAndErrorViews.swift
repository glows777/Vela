import Foundation

// MARK: - Cross-Platform Empty & Error Presentation Models (Unit-Tested on macOS & iOS)

public enum VelaEmptyStateTone: Sendable, Equatable {
    case neutral, error
}

public enum VelaErrorBannerLayout: Sendable, Equatable {
    case bar, card, compactCard
}

public enum VelaErrorBannerPolicy {
    public static func normalizedMessage(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }

    public static func cornerRadius(for layout: VelaErrorBannerLayout) -> Double {
        switch layout {
        case .bar: 0
        case .card: 14
        case .compactCard: 12
        }
    }

    public static func showsRingBorder(for layout: VelaErrorBannerLayout, explicitRing: Bool?) -> Bool {
        explicitRing ?? (layout == .card)
    }
}

#if os(iOS)
import SwiftUI

/// Shared Vela Mono empty/offline/error state card unifying tab & sheet empty states across `VelaUI`.
struct VelaEmptyStateCard<Actions: View>: View {
    let title: LocalizedStringResource
    let message: LocalizedStringResource?
    let verbatimMessage: String?
    var tone: VelaEmptyStateTone = .neutral
    var cornerRadius: CGFloat = 22
    var padding: CGFloat = 16
    var compactTypography: Bool = false
    @ViewBuilder var actions: () -> Actions

    @Environment(\.colorScheme) private var colorScheme

    init(
        title: LocalizedStringResource,
        message: LocalizedStringResource? = nil,
        verbatimMessage: String? = nil,
        tone: VelaEmptyStateTone = .neutral,
        cornerRadius: CGFloat = 22,
        padding: CGFloat = 16,
        compactTypography: Bool = false,
        @ViewBuilder actions: @escaping () -> Actions = { EmptyView() }
    ) {
        self.title = title
        self.message = message
        self.verbatimMessage = verbatimMessage
        self.tone = tone
        self.cornerRadius = cornerRadius
        self.padding = padding
        self.compactTypography = compactTypography
        self.actions = actions
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(alignment: .leading, spacing: compactTypography ? 6 : 10) {
            Text(title)
                .font(compactTypography ? .subheadline.weight(.semibold) : .headline)
                .foregroundStyle(tone == .error ? colors.blocked : colors.ink)
            Group {
                if let message { Text(message) } else if let verbatimMessage { Text(verbatim: verbatimMessage) }
            }
            .font(compactTypography || tone == .error ? .footnote : .subheadline)
            .foregroundStyle(colors.inkSecondary)
            actions()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(padding)
        .velaMonoCard(colors: colors, cornerRadius: cornerRadius)
    }
}

/// Shared status/error banner/card unifying inline & card feedback surfaces across `VelaUI`.
struct VelaErrorBanner: View {
    var title: LocalizedStringResource? = nil
    let message: String
    var isError: Bool = true
    var layout: VelaErrorBannerLayout = .card
    var showDot: Bool = true
    var leadingSystemImage: String? = nil
    var showRing: Bool? = nil
    var lineLimit: Int? = nil
    var actionTitle: LocalizedStringResource? = nil
    var actionDisabled: Bool = false
    var actionAccessibilityId: String? = nil
    var onAction: (() -> Void)? = nil
    var onDismiss: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isCard = layout == .card
        let radius = CGFloat(VelaErrorBannerPolicy.cornerRadius(for: layout))
        let hasRing = VelaErrorBannerPolicy.showsRingBorder(for: layout, explicitRing: showRing)
        let fg = isError ? colors.blocked : colors.live
        let bg = isError ? colors.blockedSoft : colors.liveSoft

        HStack(alignment: isCard ? .top : .center, spacing: 8) {
            if let leadingSystemImage {
                Image(systemName: leadingSystemImage).font(.caption).foregroundStyle(fg)
            } else if showDot {
                VelaStatusDot(state: isError ? .blocked : .live, size: 7).padding(.top, isCard ? 5 : 0)
            }
            if let title {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.caption.weight(.semibold)).foregroundStyle(fg)
                    Text(verbatim: message).font(.caption2).foregroundStyle(colors.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Text(verbatim: message)
                    .font(isCard ? .footnote.weight(.medium) : .caption.weight(.medium))
                    .foregroundStyle(fg)
                    .lineLimit(lineLimit)
                    .fixedSize(horizontal: false, vertical: lineLimit == nil)
            }
            Spacer(minLength: 4)
            if let actionTitle, let onAction {
                Button(actionTitle, action: onAction)
                    .font(layout == .bar ? .caption2.weight(.bold) : .caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                    .disabled(actionDisabled)
                    .optionalAccessibilityIdentifier(actionAccessibilityId)
            } else if let onDismiss {
                Button(VelaL10n.r("Dismiss", locale: locale), action: onDismiss)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.ink)
            }
        }
        .padding(.horizontal, layout == .bar ? 14 : (isCard ? 12 : 10))
        .padding(.vertical, layout == .bar ? 8 : (isCard ? 12 : 10))
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(bg, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay {
            if hasRing && radius > 0 {
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(isError ? colors.blockedRing : colors.live.opacity(0.3), lineWidth: 0.75)
            }
        }
    }
}

/// Shared centered loading indicator row replacing repeated `ProgressView` + caption blocks.
struct VelaLoadingStateRow: View {
    let message: LocalizedStringResource
    var verticalPadding: CGFloat = 36

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(message).font(.subheadline).foregroundStyle(VelaMonoColors.palette(for: colorScheme).inkSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .center)
        .padding(.vertical, verticalPadding)
    }
}
#endif
