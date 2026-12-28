#if os(iOS)
import SwiftUI
import VelaProtocol

public struct UsageNavRoute: Hashable, Sendable {
    public init() {}
}

/// Native iOS 26 Mono Usage dashboard with Live Quotas, 2x2 KPIs, Swift Charts daily
/// stacked bar visualization, interactive day drill-down, breakdowns, and Plan Pricing sheet.
public struct UsageView: View {
    @Bindable private var session: BridgeSessionModel
    @State private var controller: UsageController
    @State private var showingPlanSheet = false

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced

    public init(session: BridgeSessionModel) {
        self.session = session
        _controller = State(initialValue: UsageController(session: session))
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let motion = UsageVisualStyle.snappyAnimation(reduced: reduced)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                syncStatusStrip(colors: colors)

                periodPicker

                filterChipsRow(colors: colors)

                if !session.connectionStatus.isConnected {
                    offlineCard(colors: colors)
                } else if let error = controller.errorMessage, controller.activeStats == nil {
                    errorCard(message: error, colors: colors)
                } else if controller.isLoading && controller.activeStats == nil {
                    loadingCard(colors: colors)
                } else {
                    if let error = controller.errorMessage {
                        inlineErrorBanner(message: error, colors: colors)
                    }

                    if let quotaCards = controller.quotas?.cards, !quotaCards.isEmpty {
                        UsageQuotasCard(cards: quotaCards)
                    }

                    if let quotasError = controller.quotasError {
                        quotasErrorBanner(message: quotasError, colors: colors)
                    }

                    if let stats = controller.activeStats {
                        let periodIsEmpty = (controller.periodStats?.summary.totalTokens ?? 0) == 0
                        if periodIsEmpty {
                            emptyStateCard(colors: colors)
                        } else {
                            UsageKpiGrid(
                                stats: stats,
                                tokenDelta: controller.tokenDelta,
                                onTapCostCard: { showingPlanSheet = true }
                            )

                            UsageDailyChartCard(
                                columns: controller.chartColumns,
                                metric: $controller.filters.metric,
                                selectedDate: controller.filters.selectedDate,
                                isLoadingDayDrill: controller.isLoadingDayDrill,
                                onSelectDate: { date in
                                    Task { await controller.selectChartDate(date) }
                                }
                            )

                            UsageBreakdownsSection(
                                byEngine: stats.byEngine,
                                byProject: stats.byProject,
                                byMachine: stats.byMachine,
                                scopeTab: $controller.filters.scopeTab
                            )

                            UsageTopModelsCard(models: stats.byModel)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(colors.canvas.ignoresSafeArea())
        .scrollEdgeEffectStyle(.soft, for: .all)
        .refreshable {
            await controller.refreshAll()
        }
        .navigationTitle(VelaL10n.r("Usage", locale: locale))
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await controller.refreshAll() }
                } label: {
                    if controller.isRefreshing {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .fontWeight(.semibold)
                    }
                }
                .disabled(!session.connectionStatus.isConnected || controller.isRefreshing)
                .accessibilityLabel(VelaL10n.r("Refresh usage", locale: locale))
                .accessibilityIdentifier("usageRefreshButton")
            }
        }
        .sheet(isPresented: $showingPlanSheet) {
            UsagePlanPricingSheet(controller: controller)
        }
        .task(id: session.connectionStatus.isConnected) {
            guard session.connectionStatus.isConnected else { return }
            await controller.loadInitial()
        }
        .animation(motion, value: controller.filters.period)
        .animation(motion, value: controller.activeStats?.summary.totalTokens)
    }

    // MARK: - Controls

    private var periodPicker: some View {
        Picker(
            VelaL10n.r("Period", locale: locale),
            selection: Binding(
                get: { controller.filters.period },
                set: { next in
                    Task { await controller.selectPeriod(next) }
                }
            )
        ) {
            ForEach(UsagePeriod.allCases) { period in
                Text(verbatim: VelaL10n.usagePeriodLabel(period, locale: locale))
                    .tag(period)
            }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("usagePeriodPicker")
    }

    private func filterChipsRow(colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Menu {
                    Button {
                        Task { await controller.selectEngine(nil) }
                    } label: {
                        if controller.filters.selectedEngine == nil {
                            Label(VelaL10n.r("All Engines", locale: locale), systemImage: "checkmark")
                        } else {
                            Text(VelaL10n.r("All Engines", locale: locale))
                        }
                    }
                    Divider()
                    ForEach(controller.availableEngines) { engine in
                        Button {
                            Task { await controller.selectEngine(engine) }
                        } label: {
                            let label = VelaL10n.usageEngineName(engine, locale: locale)
                            if controller.filters.selectedEngine == engine {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(verbatim: label)
                            }
                        }
                    }
                } label: {
                    filterChipLabel(
                        title: controller.filters.selectedEngine.map {
                            VelaL10n.usageEngineName($0, locale: locale)
                        } ?? VelaL10n.tr("All Engines", locale: locale),
                        active: controller.filters.selectedEngine != nil,
                        chevron: true,
                        colors: colors
                    )
                }
                .accessibilityLabel(VelaL10n.r("Engine filter", locale: locale))
                .accessibilityIdentifier("usageEngineFilterMenu")

                Menu {
                    Button {
                        Task { await controller.selectHost(nil) }
                    } label: {
                        if controller.filters.selectedHost == nil {
                            Label(VelaL10n.r("All Machines", locale: locale), systemImage: "checkmark")
                        } else {
                            Text(VelaL10n.r("All Machines", locale: locale))
                        }
                    }
                    if !controller.availableHosts.isEmpty {
                        Divider()
                        ForEach(controller.availableHosts, id: \.self) { host in
                            Button {
                                Task { await controller.selectHost(host) }
                            } label: {
                                let label = VelaL10n.usageHostLabel(host, locale: locale)
                                if controller.filters.selectedHost == host {
                                    Label(label, systemImage: "checkmark")
                                } else {
                                    Text(verbatim: label)
                                }
                            }
                        }
                    }
                } label: {
                    filterChipLabel(
                        title: controller.filters.selectedHost.map {
                            VelaL10n.usageHostLabel($0, locale: locale)
                        } ?? VelaL10n.tr("All Machines", locale: locale),
                        active: controller.filters.selectedHost != nil,
                        chevron: true,
                        colors: colors
                    )
                }
                .accessibilityLabel(VelaL10n.r("Machine filter", locale: locale))
                .accessibilityIdentifier("usageHostFilterMenu")

                Button {
                    showingPlanSheet = true
                } label: {
                    let count = controller.includedEngineCount
                    let title = count > 0
                        ? VelaL10n.tr("Plan pricing (\(count))", locale: locale)
                        : VelaL10n.tr("Plan pricing", locale: locale)
                    filterChipLabel(
                        title: title,
                        active: count > 0,
                        chevron: false,
                        leadingIcon: "slider.horizontal.3",
                        colors: colors
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("usagePlanPricingButton")

                if controller.filters.hasActiveFilters {
                    Button {
                        Task { await controller.resetFilters() }
                    } label: {
                        Text(VelaL10n.r("Reset filters", locale: locale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.blocked)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(colors.blockedSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("usageResetFiltersButton")
                }
            }
        }
    }

    private func filterChipLabel(
        title: String,
        active: Bool,
        chevron: Bool,
        leadingIcon: String? = nil,
        colors: VelaMonoColors
    ) -> some View {
        HStack(spacing: 5) {
            if let leadingIcon {
                Image(systemName: leadingIcon)
                    .font(.caption2.weight(.semibold))
            }
            Text(verbatim: title)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
            if chevron {
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(active ? colors.onProminent.opacity(0.75) : colors.inkTertiary)
            }
        }
        .foregroundStyle(active ? colors.onProminent : colors.ink)
        .padding(.horizontal, 11)
        .padding(.vertical, 6)
        .background(active ? colors.prominentFill : colors.surface, in: Capsule())
        .overlay(
            Capsule()
                .stroke(active ? Color.clear : colors.hairline, lineWidth: 0.75)
        )
    }

    // MARK: - Status, Loading, Empty & Error States

    private func syncStatusStrip(colors: VelaMonoColors) -> some View {
        HStack(spacing: 7) {
            VelaStatusDot(
                state: session.connectionStatus.isConnected ? .live : .idle,
                size: 6
            )
            if controller.isRefreshing || controller.periodStats?.syncMeta.scanning == true {
                Text(VelaL10n.r("Syncing usage…", locale: locale))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
            } else if let lastSyncMs = controller.periodStats?.syncMeta.lastSyncMs {
                let rel = VelaL10n.formatRelativeTime(timestampMs: lastSyncMs, locale: locale)
                Text(VelaL10n.r("Synced \(rel)", locale: locale))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(colors.inkSecondary)
            } else {
                Text(VelaL10n.r("Not synced yet", locale: locale))
                    .font(.caption)
                    .foregroundStyle(colors.inkTertiary)
            }

            if let hostCount = controller.periodStats?.summary.hostCount, hostCount > 0 {
                Text(verbatim: "·")
                    .font(.caption)
                    .foregroundStyle(colors.inkTertiary)
                Text(VelaL10n.r("\(hostCount) hosts", locale: locale))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(colors.inkSecondary)
            }
            Spacer()
        }
        .padding(.horizontal, 4)
    }

    private func loadingCard(colors: VelaMonoColors) -> some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text(VelaL10n.r("Loading usage stats…", locale: locale))
                .font(.subheadline)
                .foregroundStyle(colors.inkSecondary)
            Spacer()
        }
        .usageMonoCard(colors: colors, padding: 18)
    }

    private func emptyStateCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(VelaL10n.r("No Usage Recorded", locale: locale))
                .font(.headline)
                .foregroundStyle(colors.ink)
            Text(
                VelaL10n.r(
                    "Run agents on your connected hosts or adjust filters to see cross-engine usage.",
                    locale: locale
                )
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            HStack(spacing: 10) {
                Button {
                    Task { await controller.refreshAll() }
                } label: {
                    Text(VelaL10n.r("Refresh", locale: locale))
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)

                if controller.filters.hasActiveFilters {
                    Button {
                        Task { await controller.resetFilters() }
                    } label: {
                        Text(VelaL10n.r("Reset filters", locale: locale))
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .usageMonoCard(colors: colors, padding: 16)
    }

    private func offlineCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(VelaL10n.r("Host Bridge Offline", locale: locale))
                .font(.headline)
                .foregroundStyle(colors.ink)
            Text(
                VelaL10n.r(
                    "Reconnect to your Host Bridge to view live usage stats and subscription quotas.",
                    locale: locale
                )
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            Button {
                session.reconnect()
            } label: {
                Text(VelaL10n.r("Reconnect Now", locale: locale))
                    .foregroundStyle(colors.onProminent)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .usageMonoCard(colors: colors, padding: 16)
    }

    private func errorCard(message: String, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(VelaL10n.r("Unable to Load Usage", locale: locale))
                .font(.headline)
                .foregroundStyle(colors.blocked)
            Text(verbatim: message)
                .font(.footnote)
                .foregroundStyle(colors.inkSecondary)
            Button {
                Task { await controller.loadInitial() }
            } label: {
                Text(VelaL10n.r("Retry", locale: locale))
                    .foregroundStyle(colors.onProminent)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .usageMonoCard(colors: colors, padding: 16)
    }

    private func quotasErrorBanner(message: String, colors: VelaMonoColors) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
                .padding(.top, 5)
            VStack(alignment: .leading, spacing: 2) {
                Text(VelaL10n.r("Unable to load quotas", locale: locale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.blocked)
                Text(verbatim: message)
                    .font(.caption2)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Button(VelaL10n.r("Retry", locale: locale)) {
                Task { await controller.retryQuotas() }
            }
            .font(.caption.weight(.bold))
            .foregroundStyle(colors.ink)
            .disabled(controller.isLoadingQuotas)
            .accessibilityIdentifier("usageQuotasRetryButton")
        }
        .padding(12)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 0.75)
        )
        .accessibilityIdentifier("usageQuotasErrorBanner")
    }

    private func inlineErrorBanner(message: String, colors: VelaMonoColors) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
                .padding(.top, 5)
            Text(verbatim: message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(colors.blocked)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            Button(VelaL10n.r("Retry", locale: locale)) {
                Task { await controller.refreshAll() }
            }
            .font(.caption.weight(.bold))
            .foregroundStyle(colors.ink)
        }
        .padding(12)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 0.75)
        )
    }
}
#endif
