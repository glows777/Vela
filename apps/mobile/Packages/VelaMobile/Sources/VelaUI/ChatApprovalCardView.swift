#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Truth-driven `AlignPrompt` Liquid Glass approval card floating above the composer.
/// Matches Desktop Wave A2: full foldable command preview with Copy, queue counter,
/// multi-select checkboxes with optimistic state + Submit, inline freeform text input,
/// cycleable `< value >` fields, scrollable `… +N more` pagination, and cancel/stale guards.
struct ChatApprovalCardView: View {
    let snapshot: HerdrApprovalSnapshot
    let isResolving: Bool
    let errorMessage: String?
    let onAction: (HerdrApprovalAction) -> Void
    let onOpenTerminal: () -> Void
    let onRefresh: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var replyText = ""
    @State private var expandedCommand = false
    @State private var copiedCommand = false
    @State private var pendingChecks: [String: Bool] = [:]
    @State private var editingOptionKey: String?
    @State private var editingDraft = ""

    private var promptSignature: String {
        let parsed = snapshot.parsed
        let opts = (parsed.options ?? []).map { "\($0.number ?? ""):\($0.label)" }.joined(separator: "|")
        return "\(snapshot.address)::\(parsed.title)::\(opts)::\(parsed.context?.queue ?? "")"
    }

    @ViewBuilder
    var body: some View {
        let parsed = snapshot.parsed
        if !HerdrApprovalHelpers.isEmptyApproval(parsed, errorMessage: errorMessage) {
            cardContent(parsed: parsed)
        }
    }

    private func cardContent(parsed: HerdrParsedApproval) -> some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        return VStack(alignment: .leading, spacing: 10) {
            headerRow(parsed: parsed, colors: colors)

            Text(verbatim: parsed.title.isEmpty ? VelaL10n.tr("Action Required", locale: locale) : parsed.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let context = parsed.context {
                contextPreview(context, colors: colors)
            } else if !parsed.screen.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                !hasAlignedDetails(parsed)
            {
                rawScreenBlock(parsed.screen, colors: colors)
            }

            if let errorMessage, !errorMessage.isEmpty {
                HStack(spacing: 6) {
                    Text(verbatim: errorMessage)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.blocked)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button(VelaL10n.r("Refresh"), action: onRefresh)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(colors.ink)
                }
                .padding(8)
                .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            actionControls(parsed: parsed, colors: colors)

            if let hints = parsed.hints, !hints.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: hints)
                    .font(.caption2)
                    .foregroundStyle(colors.inkTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 1.2)
        )
        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.45 : 0.08), radius: 14, y: 4)
        .onChange(of: promptSignature) { _, _ in
            expandedCommand = false
            pendingChecks = [:]
            editingOptionKey = nil
            editingDraft = ""
        }
        .onChange(of: snapshot.observedAtMs) { _, _ in
            if !isResolving {
                pendingChecks = [:]
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chatApprovalCard")
    }

    private func hasAlignedDetails(_ parsed: HerdrParsedApproval) -> Bool {
        if let header = parsed.header, !header.isEmpty { return true }
        return parsed.options?.contains(where: { $0.detail?.isEmpty == false }) == true
    }

    // MARK: - Header & Context Preview

    private func headerRow(parsed: HerdrParsedApproval, colors: VelaMonoColors) -> some View {
        HStack(spacing: 6) {
            VelaStatusMark(state: .blocked, size: 14)

            Text(verbatim: VelaL10n.approvalKindLabel(parsed.kind, locale: locale))
                .font(.caption2.weight(.bold))
                .foregroundStyle(colors.blocked)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(colors.blockedSoft, in: Capsule())

            if let header = parsed.header, !header.isEmpty {
                Text(verbatim: header)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(colors.surfaceSubtle, in: Capsule())
            }

            Spacer(minLength: 4)

            if let queue = parsed.context?.queue, !queue.isEmpty {
                Text(verbatim: queue)
                    .font(.caption2.monospaced().weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }

            Button(action: onRefresh) {
                Image(systemName: "arrow.clockwise")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .frame(width: 26, height: 26)
                    .background(colors.surfaceSubtle, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(isResolving)
            .accessibilityLabel(VelaL10n.r("Refresh approval"))

            if parsed.cancel == true {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onAction(.cancel)
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(colors.inkSecondary)
                        .frame(width: 26, height: 26)
                        .background(colors.surfaceSubtle, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isResolving)
                .accessibilityLabel(VelaL10n.r("Cancel prompt"))
                .accessibilityIdentifier("approvalCancelButton")
            }
        }
    }

    private func contextPreview(_ context: HerdrApprovalContext, colors: VelaMonoColors) -> some View {
        let shownCommand = HerdrApprovalHelpers.formattedCommandText(for: context)
        let commandRows = shownCommand.map { HerdrApprovalHelpers.countCommandDisplayRows($0) } ?? 0
        let foldable = commandRows > HerdrApprovalHelpers.commandFoldLineThreshold

        return VStack(alignment: .leading, spacing: 6) {
            if !context.title.isEmpty {
                Text(verbatim: context.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
            }

            ForEach(Array(context.detail.enumerated()), id: \.offset) { _, line in
                Text(verbatim: line)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let shownCommand, let rawCommand = context.command {
                VStack(alignment: .leading, spacing: 4) {
                    ZStack(alignment: .topTrailing) {
                        ScrollView(.vertical, showsIndicators: true) {
                            Text(verbatim: shownCommand)
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.ink)
                                .lineLimit(foldable && !expandedCommand ? HerdrApprovalHelpers.commandFoldLineThreshold : nil)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                                .padding(.trailing, 32)
                        }
                        .frame(maxHeight: expandedCommand ? 240 : 156)
                        .padding(10)
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )

                        Button {
                            UIPasteboard.general.string = rawCommand
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            copiedCommand = true
                            Task {
                                try? await Task.sleep(for: .milliseconds(1400))
                                await MainActor.run { copiedCommand = false }
                            }
                        } label: {
                            Image(systemName: copiedCommand ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(copiedCommand ? colors.live : colors.inkSecondary)
                                .frame(width: 26, height: 26)
                                .background(colors.surface, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .padding(6)
                        .accessibilityLabel(copiedCommand ? VelaL10n.r("Copied command") : VelaL10n.r("Copy command"))
                        .accessibilityIdentifier("approvalCopyCommand")
                    }

                    if foldable {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                expandedCommand.toggle()
                            }
                        } label: {
                            Text(
                                expandedCommand
                                    ? VelaL10n.r("Show less")
                                    : VelaL10n.r("Show all \(commandRows) lines")
                            )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.live)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("approvalToggleCommandFold")
                    }
                }
            } else if let raw = context.raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                rawScreenBlock(raw, colors: colors)
            }

            ForEach(Array(context.notes.enumerated()), id: \.offset) { _, note in
                Text(verbatim: note)
                    .font(.caption2)
                    .foregroundStyle(colors.inkTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func rawScreenBlock(_ text: String, colors: VelaMonoColors) -> some View {
        ScrollView(.vertical, showsIndicators: true) {
            Text(verbatim: text)
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
        }
        .frame(maxHeight: 112)
        .padding(10)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: - Interactive Options

    @ViewBuilder
    private func actionControls(parsed: HerdrParsedApproval, colors: VelaMonoColors) -> some View {
        switch parsed.mode {
        case .numbered, .confirm:
            let options = parsed.options ?? []
            if !options.isEmpty {
                alignedOptionsList(parsed: parsed, options: options, colors: colors)
            } else {
                terminalEscapeButton(colors: colors)
            }

        case .textInput:
            HStack(spacing: 8) {
                TextField(VelaL10n.r("Type approval reply…"), text: $replyText)
                    .font(.callout)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("approvalTextInput")

                Button {
                    let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    replyText = ""
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onAction(.text(trimmed))
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(colors.onProminent)
                        .frame(width: 34, height: 34)
                        .background(colors.prominentFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isResolving || replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("approvalTextSubmit")
            }

        case .inlineTerminal:
            terminalEscapeButton(colors: colors)
        }
    }

    private func alignedOptionsList(
        parsed: HerdrParsedApproval,
        options: [HerdrApprovalOption],
        colors: VelaMonoColors
    ) -> some View {
        let moreAbove = parsed.moreAbove ?? 0
        let moreBelow = parsed.moreBelow ?? 0
        let hasCheckboxes = options.contains(where: { $0.checked != nil })
        let anyChecked = options.enumerated().contains { idx, opt in
            opt.checked != nil && effectiveChecked(opt, index: idx)
        }
        let showSubmit = hasCheckboxes
            && ((parsed.submit != nil && (parsed.cursor ?? -1) >= 0)
                || (parsed.spaceToggles == true && parsed.submit == nil))

        return VStack(alignment: .leading, spacing: 8) {
            ScrollView(.vertical, showsIndicators: true) {
                VStack(spacing: 6) {
                    if moreAbove > 0 {
                        morePaginationRow(count: moreAbove, delta: -moreAbove, expectedMoreAbove: moreAbove, colors: colors)
                    }

                    ForEach(Array(options.enumerated()), id: \.offset) { idx, option in
                        optionRow(parsed: parsed, option: option, index: idx, colors: colors)
                    }

                    if moreBelow > 0 {
                        morePaginationRow(count: moreBelow, delta: moreBelow, expectedMoreAbove: moreAbove, colors: colors)
                    }
                }
            }
            .frame(maxHeight: 248)

            if showSubmit {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onAction(.submit)
                } label: {
                    Text(verbatim: parsed.submit?.label ?? VelaL10n.tr("Submit", locale: locale))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                        .frame(maxWidth: .infinity, minHeight: 38)
                        .background(anyChecked ? colors.prominentFill : colors.inkTertiary, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!anyChecked || isResolving)
                .accessibilityIdentifier("approvalMultiSubmit")
            }
        }
    }

    @ViewBuilder
    private func optionRow(
        parsed: HerdrParsedApproval,
        option: HerdrApprovalOption,
        index: Int,
        colors: VelaMonoColors
    ) -> some View {
        let key = HerdrApprovalHelpers.optionStableKey(option, index: index)

        if let value = option.value {
            // Cycleable field row (`< Value >`)
            HStack(spacing: 8) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onAction(.cycle(optionIndex: index, direction: "right"))
                } label: {
                    Text(verbatim: option.label)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)
                .disabled(isResolving)

                HStack(spacing: 4) {
                    if option.cycles == true {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onAction(.cycle(optionIndex: index, direction: "left"))
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(colors.inkSecondary)
                                .frame(width: 24, height: 24)
                                .background(colors.surface, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isResolving)
                    }

                    Text(verbatim: value)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 6)

                    if option.cycles == true {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onAction(.cycle(optionIndex: index, direction: "right"))
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(colors.inkSecondary)
                                .frame(width: 24, height: 24)
                                .background(colors.surface, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isResolving)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(option.selected == true ? colors.blockedRing : colors.hairline, lineWidth: 0.75)
            )
            .accessibilityIdentifier("approvalOption_\(index)")
        } else if editingOptionKey == key {
            // Inline freeform editable option row
            HStack(spacing: 8) {
                TextField(VelaL10n.r("Type a custom response…"), text: $editingDraft)
                    .font(.callout)
                    .submitLabel(.send)
                    .onSubmit { submitInlineEdit(index: index) }
                    .accessibilityIdentifier("approvalInlineTextInput")

                Button {
                    submitInlineEdit(index: index)
                } label: {
                    Text(VelaL10n.r("Send"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colors.prominentFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isResolving || editingDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button {
                    editingOptionKey = nil
                    editingDraft = ""
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colors.inkSecondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(colors.blockedRing, lineWidth: 1)
            )
        } else {
            let isCheckbox = option.checked != nil
            let isChecked = isCheckbox ? effectiveChecked(option, index: index) : false
            let isPrimary = !isCheckbox && (option.primary == true)

            Button {
                handleTapOption(option, index: index, key: key)
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    if parsed.bare != true, let num = option.number, !num.isEmpty {
                        Text(verbatim: num)
                            .font(.caption2.monospaced().weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(isPrimary ? colors.onProminent.opacity(0.75) : colors.inkTertiary)
                            .frame(width: 18, alignment: .leading)
                            .padding(.top, 2)
                    }

                    if isCheckbox {
                        Image(systemName: isChecked ? "checkmark.square.fill" : "square")
                            .font(.subheadline)
                            .foregroundStyle(isChecked ? colors.live : colors.inkSecondary)
                            .padding(.top, 1)
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(verbatim: option.label)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(isPrimary ? colors.onProminent : colors.ink)
                                .multilineTextAlignment(.leading)

                            if isPrimary {
                                Text(VelaL10n.r("Default"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(colors.onProminent.opacity(0.8))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(colors.onProminent.opacity(0.16), in: Capsule())
                            }
                        }

                        if let detail = option.detail, !detail.isEmpty {
                            Text(verbatim: detail)
                                .font(.caption2)
                                .foregroundStyle(isPrimary ? colors.onProminent.opacity(0.8) : colors.inkSecondary)
                                .multilineTextAlignment(.leading)
                        }
                    }

                    Spacer(minLength: 4)

                    if option.freeText == true {
                        Image(systemName: "pencil")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.inkTertiary)
                            .padding(.top, 2)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    isPrimary ? colors.prominentFill : colors.surfaceSubtle,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(
                            isChecked ? colors.live : (option.selected == true ? colors.blockedRing : colors.hairline),
                            lineWidth: isChecked ? 1 : 0.75
                        )
                )
            }
            .buttonStyle(.plain)
            .disabled(isResolving)
            .accessibilityIdentifier("approvalOption_\(index)")
        }
    }

    private func morePaginationRow(
        count: Int,
        delta: Int,
        expectedMoreAbove: Int,
        colors: VelaMonoColors
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onAction(.scroll(delta: delta, expectedMoreAbove: expectedMoreAbove))
        } label: {
            HStack(spacing: 6) {
                Text(verbatim: "…")
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkTertiary)
                Text(VelaL10n.r("+\(count) more options"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surfaceSubtle.opacity(0.7), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(colors.hairlineStrong, style: StrokeStyle(lineWidth: 0.75, dash: [4, 3]))
            )
        }
        .buttonStyle(.plain)
        .disabled(isResolving)
    }

    private func effectiveChecked(_ option: HerdrApprovalOption, index: Int) -> Bool {
        let key = option.number ?? String(index + 1)
        if let pending = pendingChecks[key] { return pending }
        return option.checked == true
    }

    private func handleTapOption(_ option: HerdrApprovalOption, index: Int, key: String) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        if option.freeText == true {
            editingOptionKey = key
            editingDraft = HerdrApprovalHelpers.isFreeTextPlaceholderLabel(option.label) ? "" : option.label
            return
        }
        if option.checked != nil {
            let checkKey = option.number ?? String(index + 1)
            let next = !effectiveChecked(option, index: index)
            pendingChecks[checkKey] = next
            onAction(.toggle(index))
            return
        }
        onAction(.select(index))
    }

    private func submitInlineEdit(index: Int) {
        let trimmed = editingDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        editingOptionKey = nil
        editingDraft = ""
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        onAction(.inlineText(optionIndex: index, text: trimmed))
    }

    private func terminalEscapeButton(colors: VelaMonoColors) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenTerminal()
        } label: {
            Label(VelaL10n.r("Open Terminal (>_)"), systemImage: "terminal")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(colors.onProminent)
                .frame(maxWidth: .infinity, minHeight: 38)
                .background(colors.prominentFill, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("approvalOpenTerminal")
    }
}
#endif
