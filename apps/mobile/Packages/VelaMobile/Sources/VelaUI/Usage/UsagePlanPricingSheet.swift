#if os(iOS)
import SwiftUI
import VelaProtocol

struct UsagePlanPricingSheet: View {
    @Bindable var controller: UsageController

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    private var togglesDisabled: Bool {
        !controller.isConnected || !controller.hasConfirmedPreferences
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                if controller.isLoadingPreferences && !controller.hasConfirmedPreferences {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                            Text(VelaL10n.r("Loading plan pricing…", locale: locale))
                                .font(.subheadline)
                                .foregroundStyle(colors.inkSecondary)
                        }
                    }
                } else if let loadError = controller.preferencesLoadError {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            VelaStatusDot(state: .blocked, size: 7)
                                .padding(.top, 5)
                            Text(verbatim: loadError)
                                .font(.footnote)
                                .foregroundStyle(colors.blocked)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 6)
                            Button(VelaL10n.r("Retry", locale: locale)) {
                                Task { await controller.retryPreferences() }
                            }
                            .font(.caption.weight(.bold))
                            .foregroundStyle(colors.ink)
                            .disabled(controller.isLoadingPreferences)
                            .accessibilityIdentifier("usagePlanPricingRetryButton")
                        }
                    }
                }

                Section {
                    ForEach(UsageEngine.trackedEngines) { engine in
                        let isIncluded = controller.effectiveIncludedEngines[engine.rawValue] == true
                        Toggle(
                            isOn: Binding(
                                get: { isIncluded },
                                set: { next in
                                    Task {
                                        await controller.setIncluded(next, for: engine)
                                    }
                                }
                            )
                        ) {
                            HStack(spacing: 10) {
                                UsageEngineIconView(engine: engine, size: 18)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: VelaL10n.usageEngineName(engine, locale: locale))
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                    Text(
                                        isIncluded
                                            ? VelaL10n.r("Included", locale: locale)
                                            : VelaL10n.r("API est.", locale: locale)
                                    )
                                    .font(.caption)
                                    .foregroundStyle(isIncluded ? colors.live : colors.inkSecondary)
                                }
                            }
                        }
                        .tint(colors.live)
                        .disabled(togglesDisabled)
                        .accessibilityIdentifier("usagePlanToggle_\(engine.rawValue)")
                    }
                } header: {
                    Text(VelaL10n.r("Subscription vs API pricing", locale: locale))
                } footer: {
                    Text(
                        controller.isConnected
                            ? VelaL10n.r(
                                "Mark flat-rate subscription engines as Included so they stay separate from estimated API spend.",
                                locale: locale
                            )
                            : VelaL10n.r(
                                "Reconnect to your Host Bridge to view live usage stats and subscription quotas.",
                                locale: locale
                            )
                    )
                }

                if let error = controller.preferencesError {
                    Section {
                        Text(verbatim: error)
                            .font(.footnote)
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Plan pricing", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done", locale: locale)) {
                        dismiss()
                    }
                }
            }
            .task {
                if controller.isConnected && !controller.hasConfirmedPreferences && !controller.isLoadingPreferences {
                    await controller.retryPreferences()
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(32)
    }
}
#endif
