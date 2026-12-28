#if os(iOS)
import SwiftUI
import VelaProtocol

struct UsagePlanPricingSheet: View {
    @Bindable var controller: UsageController

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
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
                        .disabled(!controller.isConnected)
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
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(32)
    }
}
#endif
