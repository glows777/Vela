import Foundation

// MARK: - Cross-Platform Form Sheet Submission Policy (Unit-Tested on macOS & iOS)

public enum VelaFormSheetPolicy {
    public static func trimmedNonEmpty(_ value: String) -> String? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    public static func canSubmit(
        isSubmitting: Bool,
        requiredFields: [String],
        extraCondition: Bool = true
    ) -> Bool {
        guard !isSubmitting, extraCondition else { return false }
        return requiredFields.allSatisfy { trimmedNonEmpty($0) != nil }
    }
}

#if os(iOS)
import SwiftUI

/// Standard native iOS 26 Concentric Liquid Glass modal `Form` sheet scaffold unifying
/// all form sheets across Herdr, Projects, and Settings.
struct VelaFormSheetScaffold<Content: View>: View {
    let title: LocalizedStringResource
    var cancelTitle: LocalizedStringResource? = nil
    let submitTitle: LocalizedStringResource
    let isSubmitting: Bool
    let submitDisabled: Bool
    var disableCancelWhileSubmitting: Bool = false
    var submitAccessibilityId: String? = nil
    var errorMessage: String? = nil
    var detents: Set<PresentationDetent>? = [.medium, .large]
    let onCancel: () -> Void
    let onSubmit: () -> Void
    @ViewBuilder let content: () -> Content

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        NavigationStack {
            Form {
                content()
                if let errorMessage, !errorMessage.isEmpty {
                    Section {
                        Text(verbatim: errorMessage).font(.footnote.weight(.medium)).foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(cancelTitle ?? VelaL10n.r("Cancel", locale: locale), action: onCancel)
                        .disabled(disableCancelWhileSubmitting && isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: onSubmit) {
                        if isSubmitting { ProgressView().controlSize(.small) } else { Text(submitTitle) }
                    }
                    .disabled(submitDisabled)
                    .optionalAccessibilityIdentifier(submitAccessibilityId)
                }
            }
        }
        .modifier(OptionalDetentsModifier(detents: detents))
        .presentationCornerRadius(36)
    }
}

private struct OptionalDetentsModifier: ViewModifier {
    let detents: Set<PresentationDetent>?
    func body(content: Content) -> some View {
        if let detents { content.presentationDetents(detents) } else { content }
    }
}
#endif
