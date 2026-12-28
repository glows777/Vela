#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - Live Quotas Card (Auto-Hidden When Empty)

struct UsageQuotasCard: View {
    let cards: [UsageQuotaCard]

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        if !cards.isEmpty {
            let colors = VelaMonoColors.palette(for: colorScheme)
            let motion = UsageVisualStyle.snappyAnimation(reduced: reduced)

            VStack(alignment: .leading, spacing: 12) {
                Text(VelaL10n.tr("Live Quotas", locale: locale).uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.6)
                    .foregroundStyle(colors.inkTertiary)

                ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                    quotaCardBody(card, colors: colors, motion: motion)
                    if index < cards.count - 1 {
                        Divider()
                    }
                }
            }
            .usageMonoCard(colors: colors)
            .accessibilityIdentifier("usageLiveQuotasCard")
        }
    }

    private func quotaCardBody(
        _ card: UsageQuotaCard,
        colors: VelaMonoColors,
        motion: Animation?
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                EngineIcon(engine: card.engine.rawValue, size: 16)
                Text(verbatim: card.planLabel ?? card.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Text(verbatim: VelaL10n.usageQuotaSourceLabel(card.source, locale: locale))
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkTertiary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(colors.surfaceSubtle, in: Capsule())
            }

            ForEach(card.windows) { window in
                let tone = UsageVisualStyle.quotaColor(
                    remainingPercent: window.remainingPercent,
                    colors: colors,
                    colorScheme: colorScheme
                )
                let resetLabel = VelaL10n.usageResetCountdown(isoString: window.resetsAt, locale: locale)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(verbatim: window.label)
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        Text(VelaL10n.r("\(window.remainingPercent)% left", locale: locale))
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(tone)
                        if let resetLabel {
                            Text(verbatim: "· \(resetLabel)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                        }
                    }

                    GeometryReader { geo in
                        let fraction = min(1.0, max(0.02, Double(window.remainingPercent) / 100.0))
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(colors.hairline)
                            Capsule()
                                .fill(tone)
                                .frame(width: max(4, geo.size.width * fraction))
                                .animation(motion, value: window.remainingPercent)
                        }
                    }
                    .frame(height: 5)
                }
            }
        }
    }
}

// MARK: - 2x2 Hero KPI Grid

struct UsageKpiGrid: View {
    let stats: UsageStatsResponse
    let tokenDelta: Double?
    let onTapCostCard: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    private let columns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
    ]

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let summary = stats.summary
        let inPlan = UsageFormatters.inPlanModelCount(in: stats)
        let costDisplay = UsageFormatters.costDisplay(
            costUsd: summary.costUsd,
            status: summary.costStatus
        )

        LazyVGrid(columns: columns, spacing: 10) {
            kpiCard(
                title: VelaL10n.tr("Total Tokens", locale: locale),
                value: UsageFormatters.formatTokens(summary.totalTokens),
                valueColor: colors.ink,
                footnote: VelaL10n.tr(
                    "In \(UsageFormatters.formatTokens(summary.inputTokens)) · Out \(UsageFormatters.formatTokens(summary.outputTokens))",
                    locale: locale
                ),
                badge: tokenDelta.map { delta in
                    (
                        text: UsageFormatters.formatSignedPercentDelta(delta),
                        color: delta >= 0 ? colors.live : colors.blocked,
                        softBackground: delta >= 0 ? colors.liveSoft : colors.blockedSoft
                    )
                },
                colors: colors
            )

            kpiCard(
                title: VelaL10n.tr("Cache Hit Rate", locale: locale),
                value: UsageFormatters.formatPercentRate(summary.cacheHitRate),
                valueColor: UsageVisualStyle.cacheColor(
                    rate: summary.cacheHitRate,
                    totalTokens: summary.totalTokens,
                    colors: colors
                ),
                footnote: VelaL10n.tr(
                    "Read \(UsageFormatters.formatTokens(summary.cacheReadTokens)) · ≥84%",
                    locale: locale
                ),
                badge: nil,
                colors: colors
            )

            Button(action: onTapCostCard) {
                kpiCard(
                    title: VelaL10n.tr("Est. Cost", locale: locale),
                    value: VelaL10n.usageCostLabel(costDisplay, locale: locale),
                    valueColor: summary.costStatus == .included || summary.costStatus == .unknown
                        ? colors.inkSecondary
                        : colors.ink,
                    footnote: costFootnote(inPlan: inPlan, unpriced: summary.unpricedModelCount),
                    badge: nil,
                    colors: colors
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("usageKpiCostCard")

            kpiCard(
                title: VelaL10n.tr("Active Turns", locale: locale),
                value: UsageFormatters.formatCount(summary.turns),
                valueColor: colors.ink,
                footnote: VelaL10n.tr("\(summary.activeDays) active days", locale: locale),
                badge: nil,
                colors: colors
            )
        }
        .accessibilityIdentifier("usageKpiGrid")
    }

    private func costFootnote(inPlan: Int, unpriced: Int) -> String {
        var parts: [String] = []
        if inPlan > 0 {
            parts.append(VelaL10n.tr("\(inPlan) in plan", locale: locale))
        }
        if unpriced > 0 {
            parts.append(VelaL10n.tr("\(unpriced) unpriced", locale: locale))
        }
        if parts.isEmpty {
            return VelaL10n.tr("API est.", locale: locale)
        }
        return parts.joined(separator: " · ")
    }

    private func kpiCard(
        title: String,
        value: String,
        valueColor: Color,
        footnote: String,
        badge: (text: String, color: Color, softBackground: Color)?,
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Text(verbatim: title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let badge {
                    Text(verbatim: badge.text)
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(badge.color)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(badge.softBackground, in: Capsule())
                }
            }
            Text(verbatim: value)
                .font(.title3.weight(.bold).monospacedDigit())
                .foregroundStyle(valueColor)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(verbatim: footnote)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .usageMonoCard(colors: colors, padding: 13)
    }
}
#endif
