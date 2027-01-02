#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native iOS 26 Paper & Ink Mono inline card for Cross-5-Engine `afterturn`
/// Skill Auto-Extraction (`0 WKWebView`).
public struct SkillSuggestionCardView: View {
    public let suggestion: SkillSuggestionRecord
    public let terminalAddress: String
    public let onAccept: () async throws -> SkillSuggestionActionResult
    public let onDismiss: () async throws -> SkillSuggestionActionResult
    public let onHideAccepted: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var isPreviewExpanded = false
    @State private var busyAction: BusyAction?
    @State private var localError: String?

    private enum BusyAction {
        case accept
        case dismiss
    }

    public init(
        suggestion: SkillSuggestionRecord,
        terminalAddress: String,
        onAccept: @escaping () async throws -> SkillSuggestionActionResult,
        onDismiss: @escaping () async throws -> SkillSuggestionActionResult,
        onHideAccepted: (() -> Void)? = nil
    ) {
        self.suggestion = suggestion
        self.terminalAddress = terminalAddress
        self.onAccept = onAccept
        self.onDismiss = onDismiss
        self.onHideAccepted = onHideAccepted
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        switch suggestion.status {
        case .accepted:
            acceptedBody(colors: colors)
        case .pending:
            pendingBody(colors: colors)
        case .dismissed, .analyzing:
            EmptyView()
        }
    }

    private func pendingBody(colors: VelaMonoColors) -> some View {
        let isUpdate = suggestion.action == .updated
        let displayError = localError ?? suggestion.error
        let isBusy = busyAction != nil

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 4) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 10, weight: .semibold))
                    Text(verbatim: VelaL10n.skillSuggestionActionBadge(suggestion.action, locale: locale))
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(isUpdate ? colors.inkSecondary : colors.live)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(isUpdate ? colors.surfaceSubtle : colors.liveSoft, in: Capsule())

                Text(verbatim: suggestion.skillName)
                    .font(.subheadline.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isPreviewExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text(
                            verbatim: isPreviewExpanded
                                ? VelaL10n.tr("Hide preview", locale: locale)
                                : VelaL10n.tr("Preview SKILL.md", locale: locale)
                        )
                        .font(.caption2.weight(.medium))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .rotationEffect(.degrees(isPreviewExpanded ? 90 : 0))
                    }
                    .foregroundStyle(colors.inkSecondary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("skillSuggestionPreviewToggle_\(suggestion.id)")
            }

            Text(verbatim: suggestion.skillDescription)
                .font(.subheadline)
                .foregroundStyle(colors.ink)
                .lineLimit(2)

            if !suggestion.reasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: suggestion.reasoning)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
            }

            if isPreviewExpanded {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 8) {
                        Text(verbatim: "SKILL.md")
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        Spacer()
                        VelaCopyFeedbackButton(text: suggestion.content) { copied in
                            HStack(spacing: 4) {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(
                                    verbatim: copied
                                        ? VelaL10n.tr("Copied", locale: locale)
                                        : VelaL10n.tr("Copy", locale: locale)
                                )
                                .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(copied ? colors.live : colors.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(colors.surface, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("skillSuggestionCopy_\(suggestion.id)")
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(colors.hairline).frame(height: 0.5)
                    }

                    ScrollView(.vertical) {
                        Text(verbatim: suggestion.content)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(colors.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                            .padding(10)
                    }
                    .frame(maxHeight: 220)
                }
                .velaMonoCard(colors: colors, cornerRadius: 12, fill: colors.surfaceSubtle, clipped: true)
                .accessibilityIdentifier("skillSuggestionPreview_\(suggestion.id)")
            }

            if let displayError, !displayError.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: displayError)
                    .font(.caption)
                    .foregroundStyle(colors.blocked)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .accessibilityIdentifier("skillSuggestionError_\(suggestion.id)")
            }

            Text(verbatim: VelaL10n.tr("Dismissing silences skill suggestions for this session.", locale: locale))
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)

            HStack(spacing: 8) {
                Spacer()
                Button {
                    runDismiss()
                } label: {
                    HStack(spacing: 5) {
                        if busyAction == .dismiss {
                            ProgressView().controlSize(.mini)
                        }
                        Text(verbatim: VelaL10n.tr("Dismiss", locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .accessibilityIdentifier("skillSuggestionDismiss_\(suggestion.id)")

                Button {
                    runAccept()
                } label: {
                    HStack(spacing: 5) {
                        if busyAction == .accept {
                            ProgressView().controlSize(.mini).tint(colors.onProminent)
                        }
                        Text(verbatim: VelaL10n.skillSuggestionPrimaryAction(suggestion.action, locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.onProminent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(colors.prominentFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .accessibilityIdentifier("skillSuggestionAccept_\(suggestion.id)")
            }
        }
        .padding(12)
        .velaMonoCard(colors: colors, cornerRadius: 16)
        .accessibilityIdentifier("skillSuggestionCard_\(suggestion.id)")
    }

    private func acceptedBody(colors: VelaMonoColors) -> some View {
        let savedPath = "~/.agents/skills/\(suggestion.skillName)"
        let engines = suggestion.syncedEngines ?? []

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(colors.live)
                Text(verbatim: VelaL10n.skillSuggestionAcceptedTitle(suggestion.action, locale: locale))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(verbatim: suggestion.skillName)
                    .font(.subheadline.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 4)
                if let onHideAccepted {
                    Button {
                        onHideAccepted()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VelaL10n.tr("Hide skill confirmation", locale: locale))
                    .accessibilityIdentifier("skillSuggestionClose_\(suggestion.id)")
                }
            }

            Text(verbatim: VelaL10n.skillSuggestionSavedPath(savedPath, locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkSecondary)
                .lineLimit(1)
                .truncationMode(.middle)

            if !engines.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(engines, id: \.self) { engine in
                            HStack(spacing: 4) {
                                EngineIcon(engine: engine, size: 11, monochrome: true)
                                Text(verbatim: engine)
                                    .font(.caption2.monospaced().weight(.medium))
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .velaCapsulePill(fill: colors.surfaceSubtle, border: colors.hairline)
                        }
                    }
                }
            }
        }
        .padding(12)
        .velaMonoCard(colors: colors, cornerRadius: 16)
        .accessibilityIdentifier("skillSuggestionAcceptedCard_\(suggestion.id)")
    }

    private func runAccept() {
        guard busyAction == nil else { return }
        busyAction = .accept
        localError = nil
        Task {
            defer { busyAction = nil }
            do {
                let result = try await onAccept()
                if result.ok {
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                } else {
                    let trimmed = result.error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    localError = trimmed.isEmpty
                        ? VelaL10n.tr("Could not save skill.", locale: locale)
                        : trimmed
                }
            } catch is CancellationError {
                return
            } catch {
                localError = error.localizedDescription
            }
        }
    }

    private func runDismiss() {
        guard busyAction == nil else { return }
        busyAction = .dismiss
        localError = nil
        Task {
            defer { busyAction = nil }
            do {
                let result = try await onDismiss()
                if !result.ok {
                    let trimmed = result.error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    localError = trimmed.isEmpty
                        ? VelaL10n.tr("Could not dismiss suggestion.", locale: locale)
                        : trimmed
                }
            } catch is CancellationError {
                return
            } catch {
                localError = error.localizedDescription
            }
        }
    }
}

/// Inline stack of visible skill suggestions (and load-error retry banner) for a Herdr terminal inside `ChatStageView`.
struct ChatSkillSuggestionsSection: View {
    @Bindable var session: BridgeSessionModel
    let terminalAddress: String

    @Environment(\.locale) private var locale

    var body: some View {
        let items = session.visibleSkillSuggestions(for: terminalAddress)
        let loadError = session.skillSuggestionLoadError(for: terminalAddress)
        if !items.isEmpty || loadError != nil {
            VStack(alignment: .leading, spacing: 10) {
                if let loadError {
                    VelaErrorBanner(
                        message: VelaL10n.tr(
                            "Could not load skill suggestions: \(loadError)",
                            locale: locale
                        ),
                        layout: .compactCard,
                        showDot: false,
                        actionTitle: VelaL10n.r("Retry", locale: locale),
                        onAction: {
                            Task {
                                await session.loadSkillSuggestions(for: terminalAddress)
                            }
                        }
                    )
                    .accessibilityIdentifier("chatSkillSuggestionsLoadError")
                }

                ForEach(items, id: \.id) { suggestion in
                    SkillSuggestionCardView(
                        suggestion: suggestion,
                        terminalAddress: terminalAddress,
                        onAccept: {
                            try await session.performAcceptSkillSuggestion(
                                terminal: terminalAddress,
                                id: suggestion.id
                            )
                        },
                        onDismiss: {
                            try await session.performDismissSkillSuggestion(
                                terminal: terminalAddress,
                                id: suggestion.id
                            )
                        },
                        onHideAccepted: {
                            session.hideAcceptedSkillSuggestion(id: suggestion.id)
                        }
                    )
                }
            }
            .accessibilityIdentifier("chatSkillSuggestionsSection")
        }
    }
}
#endif
