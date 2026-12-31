#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - By Engine & By Project/Machine Breakdowns

struct UsageBreakdownsSection: View {
    let byEngine: [UsageEngineBreakdown]
    let byProject: [UsageProjectBreakdown]
    let byMachine: [UsageMachineBreakdown]
    @Binding var scopeTab: UsageScopeTab

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let motion = UsageVisualStyle.snappyAnimation(reduced: reduced)

        VStack(spacing: 14) {
            if !byEngine.isEmpty {
                byEngineCard(colors: colors, motion: motion)
            }
            if !byProject.isEmpty || !byMachine.isEmpty {
                byScopeCard(colors: colors, motion: motion)
            }
        }
    }

    private func byEngineCard(colors: VelaMonoColors, motion: Animation?) -> some View {
        let maxTokens = max(1, byEngine.map(\.totalTokens).max() ?? 1)

        return VStack(alignment: .leading, spacing: 12) {
            Text(VelaL10n.tr("By Engine", locale: locale).uppercased())
                .font(.caption.weight(.bold))
                .tracking(0.6)
                .foregroundStyle(colors.inkTertiary)

            VStack(spacing: 12) {
                ForEach(byEngine) { item in
                    let barFraction = min(1.0, max(0.02, Double(item.totalTokens) / Double(maxTokens)))
                    let cachePct = Int((item.cacheHitRate * 100.0).rounded())
                    let engineColor = UsageVisualStyle.engineColor(item.engine, colorScheme: colorScheme)

                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 7) {
                            UsageEngineIconView(engine: item.engine, size: 15)
                            Text(verbatim: VelaL10n.usageEngineName(item.engine, locale: locale))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            if item.included {
                                Text(VelaL10n.r("Included", locale: locale))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(colors.live)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(colors.liveSoft, in: Capsule())
                            }
                            Spacer(minLength: 6)
                            Text(VelaL10n.r("\(cachePct)% cache", locale: locale))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(colors.inkTertiary)
                            Text(verbatim: UsageFormatters.formatTokens(item.totalTokens))
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(colors.ink)
                        }

                        breakdownProgressBar(
                            fraction: barFraction,
                            fill: engineColor,
                            colors: colors,
                            motion: motion,
                            value: item.totalTokens
                        )
                    }
                }
            }
        }
        .usageMonoCard(colors: colors)
        .accessibilityIdentifier("usageByEngineCard")
    }

    private func byScopeCard(colors: VelaMonoColors, motion: Animation?) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Text(VelaL10n.tr("By Project & Machine", locale: locale).uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.6)
                    .foregroundStyle(colors.inkTertiary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Picker(VelaL10n.r("Breakdown", locale: locale), selection: $scopeTab) {
                    ForEach(UsageScopeTab.allCases) { tab in
                        Text(verbatim: VelaL10n.usageScopeTabLabel(tab, locale: locale))
                            .tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 164)
                .accessibilityIdentifier("usageScopePicker")
            }

            Group {
                switch scopeTab {
                case .projects:
                    scopeRows(
                        items: byProject.map { item in
                            ScopeRowModel(
                                id: item.id,
                                title: VelaL10n.usageProjectLabel(item.projectSlug, locale: locale),
                                tokens: item.totalTokens,
                                costText: VelaL10n.usageCostLabel(
                                    UsageFormatters.costDisplay(costUsd: item.costUsd, status: item.costStatus),
                                    locale: locale
                                ),
                                remoteStatus: nil
                            )
                        },
                        colors: colors,
                        motion: motion
                    )
                case .machines:
                    scopeRows(
                        items: byMachine.map { item in
                            ScopeRowModel(
                                id: item.id,
                                title: VelaL10n.usageHostLabel(item.host, locale: locale),
                                tokens: item.totalTokens,
                                costText: VelaL10n.usageCostLabel(
                                    UsageFormatters.costDisplay(costUsd: item.costUsd, status: item.costStatus),
                                    locale: locale
                                ),
                                remoteStatus: item.remoteStatus
                            )
                        },
                        colors: colors,
                        motion: motion
                    )
                }
            }
            .animation(motion, value: scopeTab)
        }
        .usageMonoCard(colors: colors)
        .accessibilityIdentifier("usageByScopeCard")
    }

    private struct ScopeRowModel: Identifiable {
        let id: String
        let title: String
        let tokens: Int
        let costText: String
        let remoteStatus: UsageRemoteSyncStatus?
    }

    @ViewBuilder
    private func scopeRows(
        items: [ScopeRowModel],
        colors: VelaMonoColors,
        motion: Animation?
    ) -> some View {
        let maxTokens = max(1, items.map(\.tokens).max() ?? 1)
        VStack(spacing: 11) {
            ForEach(items) { item in
                let fraction = min(1.0, max(0.02, Double(item.tokens) / Double(maxTokens)))
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(verbatim: item.title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if let status = item.remoteStatus {
                            let isHealthy = status == .ok || status == .syncing
                            Text(verbatim: VelaL10n.usageRemoteStatusLabel(status, locale: locale))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(isHealthy ? colors.live : colors.blocked)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(
                                    isHealthy ? colors.liveSoft : colors.blockedSoft,
                                    in: Capsule()
                                )
                        }
                        Spacer(minLength: 6)
                        Text(verbatim: item.costText)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(colors.inkTertiary)
                        Text(verbatim: UsageFormatters.formatTokens(item.tokens))
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(colors.ink)
                    }

                    breakdownProgressBar(
                        fraction: fraction,
                        fill: colors.ink,
                        colors: colors,
                        motion: motion,
                        value: item.tokens
                    )
                }
            }
        }
    }

    private func breakdownProgressBar(
        fraction: Double,
        fill: Color,
        colors: VelaMonoColors,
        motion: Animation?,
        value: Int
    ) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(colors.hairline)
                Capsule()
                    .fill(fill)
                    .frame(width: max(4, geo.size.width * fraction))
                    .animation(motion, value: value)
            }
        }
        .frame(height: 5)
    }
}

// MARK: - Top Models Card

struct UsageTopModelsCard: View {
    let models: [UsageModelBreakdown]

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var showAll = false

    private let initialVisibleLimit = 8

    private var visibleModels: [UsageModelBreakdown] {
        showAll ? models : Array(models.prefix(initialVisibleLimit))
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let motion = UsageVisualStyle.snappyAnimation(reduced: reduced)

        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(VelaL10n.tr("Top Models", locale: locale).uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.6)
                    .foregroundStyle(colors.inkTertiary)
                Spacer()
                if !models.isEmpty {
                    Text(verbatim: "\(models.count)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(colors.inkTertiary)
                }
            }

            if models.isEmpty {
                Text(VelaL10n.r("No matching models", locale: locale))
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(visibleModels.enumerated()), id: \.element.id) { idx, row in
                        modelRow(row, colors: colors)
                        if idx < visibleModels.count - 1 {
                            Divider().padding(.leading, 26)
                        }
                    }
                }

                if models.count > initialVisibleLimit {
                    Button {
                        withAnimation(motion) {
                            showAll.toggle()
                        }
                    } label: {
                        Text(
                            showAll
                                ? VelaL10n.r("Show fewer", locale: locale)
                                : VelaL10n.r("Show all \(models.count) models", locale: locale)
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 2)
                }
            }
        }
        .usageMonoCard(colors: colors)
        .accessibilityIdentifier("usageTopModelsCard")
    }

    private func modelRow(_ row: UsageModelBreakdown, colors: VelaMonoColors) -> some View {
        let costDisplay = UsageFormatters.costDisplay(costUsd: row.costUsd, status: row.costStatus)
        let costText = VelaL10n.usageCostLabel(costDisplay, locale: locale)
        let cachePct = Int((row.cacheHitRate * 100.0).rounded())

        return HStack(alignment: .center, spacing: 10) {
            UsageEngineIconView(engine: row.engine, size: 16)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(verbatim: row.model)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if row.isAux {
                        Text(verbatim: "aux")
                            .font(.caption2.weight(.semibold).monospaced())
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(colors.surfaceSubtle, in: Capsule())
                            .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.5))
                    }
                }
                HStack(spacing: 5) {
                    Text(verbatim: VelaL10n.usageEngineName(row.engine, locale: locale))
                    Text(verbatim: "·")
                    Text(VelaL10n.r("\(row.turns) turns", locale: locale))
                    Text(verbatim: "·")
                    Text(VelaL10n.r("\(cachePct)% cache", locale: locale))
                }
                .font(.caption2.monospacedDigit())
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
            }

            Spacer(minLength: 8)

            VStack(alignment: .trailing, spacing: 2) {
                Text(verbatim: costText)
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(costColor(for: costDisplay, colors: colors))
                Text(verbatim: UsageFormatters.formatTokens(row.totalTokens))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(colors.inkSecondary)
            }
        }
        .padding(.vertical, 9)
    }

    private func costColor(for display: UsageCostDisplay, colors: VelaMonoColors) -> Color {
        switch display {
        case .priced: colors.ink
        case .included: colors.live
        case .unknown: colors.inkTertiary
        }
    }
}
#endif
