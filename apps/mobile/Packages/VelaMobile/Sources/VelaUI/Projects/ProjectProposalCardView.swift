#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Interactive `Start new threads` Batch Proposal Card

public struct ProjectProposalCardView: View {
    public struct DisplayItem: Identifiable {
        public let id: String
        public let title: String
        public let description: String?
        public let prompt: String?
        public let engine: String?
        public let branch: String?
        public let machine: String?
        public let status: ProjectThreadProposalItemStatus
        public let threadId: String?
        public let error: String?
    }

    public let proposalId: String
    public let projectSlug: String?
    public let title: String?
    public let items: [DisplayItem]
    public let overallStatusLabel: String?
    public let isOverallStarted: Bool
    public let handlers: ProjectInlineActionHandlers?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var detailsExpanded = false
    @State private var summaryExpanded = false
    @State private var inspectedPromptItem: DisplayItem?

    public init(
        proposalId: String,
        projectSlug: String?,
        title: String?,
        liveProposal: ProjectThreadProposal?,
        fallbackStatus: CanonicalProjectProposalStatus?,
        fallbackItems: [CanonicalProjectThreadProposalItem],
        handlers: ProjectInlineActionHandlers?
    ) {
        self.proposalId = proposalId
        self.projectSlug = projectSlug
        self.title = title
        self.handlers = handlers

        if let liveProposal {
            self.items = liveProposal.items.map {
                DisplayItem(
                    id: $0.id,
                    title: $0.title,
                    description: $0.description,
                    prompt: $0.prompt,
                    engine: $0.engine?.engine.rawValue,
                    branch: $0.branchName,
                    machine: $0.machine,
                    status: $0.status,
                    threadId: $0.threadId,
                    error: $0.error
                )
            }
            self.isOverallStarted = liveProposal.status == .resolved
            self.overallStatusLabel = Self.mapWireProposalStatus(liveProposal.status)
        } else {
            self.items = fallbackItems.map { item in
                let mapped: ProjectThreadProposalItemStatus = switch item.status ?? .pending {
                case .pending: .pending
                case .started: .started
                case .dismissed: .dismissed
                }
                return DisplayItem(
                    id: item.itemId,
                    title: item.title,
                    description: item.description,
                    prompt: item.prompt,
                    engine: item.engine,
                    branch: item.branch,
                    machine: nil,
                    status: mapped,
                    threadId: item.threadId,
                    error: nil
                )
            }
            self.isOverallStarted = fallbackStatus == .started
            self.overallStatusLabel = fallbackStatus.map { Self.mapCanonicalStatus($0) }
        }
    }

    public init(
        proposal: ProjectThreadProposal,
        handlers: ProjectInlineActionHandlers?
    ) {
        self.init(
            proposalId: proposal.id,
            projectSlug: proposal.projectSlug,
            title: proposal.summary,
            liveProposal: proposal,
            fallbackStatus: nil,
            fallbackItems: [],
            handlers: handlers
        )
    }

    private var visibleItems: [DisplayItem] {
        items.filter { $0.status != .dismissed }
    }

    private var pendingItems: [DisplayItem] {
        visibleItems.filter { $0.status == .pending }
    }

    private var actionableItems: [DisplayItem] {
        visibleItems.filter { $0.status == .pending || $0.status == .failed }
    }

    private var allVisibleStarted: Bool {
        !visibleItems.isEmpty && visibleItems.allSatisfy { $0.status == .started }
    }

    private var trimmedSummary: String? {
        guard let raw = title?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var startedBatchLabel: String {
        if visibleItems.count == 1 {
            return VelaL10n.tr("Started 1 thread", locale: locale)
        }
        return VelaL10n.tr("Started \(visibleItems.count) threads", locale: locale)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let allBusy = handlers?.isProposalBusy(proposalId, nil) ?? false

        Group {
            if visibleItems.isEmpty {
                EmptyView()
            } else if allVisibleStarted && !detailsExpanded {
                compactSettledCard(colors: colors)
            } else {
                expandedProposalCard(allBusy: allBusy, colors: colors)
            }
        }
        .sheet(item: $inspectedPromptItem) { item in
            ProposalPromptSheetView(item: item)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    private func compactSettledCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.live)
                Text(verbatim: startedBatchLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.live)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        detailsExpanded = true
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text(VelaL10n.tr("Details", locale: locale))
                            .font(.caption2.weight(.medium))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(colors.inkSecondary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projectProposalToggleDetails_\(proposalId)")
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(visibleItems) { item in
                        if let threadId = item.threadId, let handlers {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                handlers.onSelectThread(threadId)
                            } label: {
                                settledThreadChipLabel(title: item.title, colors: colors)
                            }
                            .buttonStyle(.plain)
                        } else {
                            settledThreadChipLabel(title: item.title, colors: colors)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("projectProposalCard_\(proposalId)")
    }

    private func settledThreadChipLabel(title: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(colors.live)
                .frame(width: 6, height: 6)
            Text(verbatim: title)
                .font(.caption2.weight(.medium))
                .foregroundStyle(colors.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(colors.surfaceSubtle, in: Capsule())
    }

    private func expandedProposalCard(allBusy: Bool, colors: VelaMonoColors) -> some View {
        let summary = trimmedSummary

        return VStack(alignment: .leading, spacing: 9) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 7) {
                    Text(VelaL10n.tr("Start new threads", locale: locale))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(verbatim: "\(visibleItems.count)")
                        .font(.caption2.monospaced().weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(colors.surfaceSubtle, in: Capsule())
                    Spacer(minLength: 4)
                    if allVisibleStarted {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                detailsExpanded = false
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Text(VelaL10n.tr("Collapse", locale: locale))
                                    .font(.caption2.weight(.medium))
                                Image(systemName: "chevron.up")
                                    .font(.system(size: 9, weight: .semibold))
                            }
                            .foregroundStyle(colors.inkSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("projectProposalToggleDetails_\(proposalId)")
                    } else if let statusKey = overallStatusLabel {
                        statusPill(
                            localizedStatus(statusKey),
                            tone: isOverallStarted ? colors.live : colors.inkSecondary,
                            fill: isOverallStarted ? colors.liveSoft : colors.surfaceSubtle
                        )
                    }
                }

                if let summary {
                    ProposalSummaryLine(
                        proposalId: proposalId,
                        summary: summary,
                        colors: colors,
                        locale: locale,
                        expanded: $summaryExpanded
                    )
                }
            }

            VStack(alignment: .leading, spacing: 7) {
                ForEach(visibleItems) { item in
                    proposalItemRow(item, allBusy: allBusy, colors: colors)
                }
            }

            if let handlers, !actionableItems.isEmpty {
                VStack(spacing: 6) {
                    if !pendingItems.isEmpty {
                        Button {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            handlers.onStartAllProposed(proposalId)
                        } label: {
                            HStack(spacing: 6) {
                                if allBusy {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(colors.onProminent)
                                }
                                Text(VelaL10n.r("Start \(pendingItems.count) threads", locale: locale))
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(colors.onProminent)
                            }
                            .frame(maxWidth: .infinity, minHeight: 36)
                            .background(colors.prominentFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(allBusy)
                        .accessibilityIdentifier("projectProposalStartAll_\(proposalId)")
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        for item in actionableItems {
                            handlers.onDismissProposedItem(proposalId, item.id)
                        }
                    } label: {
                        Text(VelaL10n.tr("Dismiss all", locale: locale))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(maxWidth: .infinity, minHeight: 26)
                    }
                    .buttonStyle(.plain)
                    .disabled(allBusy)
                    .accessibilityIdentifier("projectProposalDismissAll_\(proposalId)")
                }
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("projectProposalCard_\(proposalId)")
    }

    private func proposalItemRow(
        _ item: DisplayItem,
        allBusy: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let itemBusy = allBusy || (handlers?.isProposalBusy(proposalId, item.id) ?? false)
        let summaryText = ProjectsMessagesHelpers.proposalSummaryText(
            description: item.description,
            prompt: item.prompt
        )
        let hasPrompt = !(item.prompt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let meta = [item.machine.map { "ssh · \($0)" } ?? "local", item.branch]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                EngineIcon(engine: item.engine, size: 16)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: item.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                    if let summaryText {
                        Text(verbatim: summaryText)
                            .font(.caption2)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    }
                    HStack(spacing: 6) {
                        if !meta.isEmpty {
                            Text(verbatim: meta)
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                        }
                        if hasPrompt {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                inspectedPromptItem = item
                            } label: {
                                HStack(spacing: 3) {
                                    Text(VelaL10n.tr("Prompt", locale: locale))
                                        .font(.system(size: 10.5, weight: .medium))
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 8.5, weight: .semibold))
                                }
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(colors.surface, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .stroke(colors.hairline, lineWidth: 0.75)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("proposalPromptButton_\(item.id)")
                        }
                    }
                }

                Spacer(minLength: 4)

                trailingControls(for: item, busy: itemBusy, colors: colors)
            }

            if let err = item.error, !err.isEmpty {
                Text(verbatim: err)
                    .font(.caption2)
                    .foregroundStyle(colors.blocked)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private func trailingControls(
        for item: DisplayItem,
        busy: Bool,
        colors: VelaMonoColors
    ) -> some View {
        switch item.status {
        case .pending, .failed:
            let isFailed = item.status == .failed
            if let handlers {
                HStack(spacing: 5) {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        handlers.onStartProposedItem(proposalId, item.id)
                    } label: {
                        Group {
                            if busy {
                                ProgressView().controlSize(.mini)
                            } else {
                                Text(
                                    isFailed
                                        ? VelaL10n.tr("Retry", locale: locale)
                                        : VelaL10n.tr("Start", locale: locale)
                                )
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(isFailed ? colors.blocked : colors.ink)
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(colors.surface, in: Capsule())
                        .overlay(
                            Capsule().stroke(isFailed ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityIdentifier("proposalStartItem_\(item.id)")

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        handlers.onDismissProposedItem(proposalId, item.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 24, height: 24)
                            .background(colors.surface, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityLabel(VelaL10n.r("Dismiss proposal", locale: locale))
                    .accessibilityIdentifier("proposalDismissItem_\(item.id)")
                }
            } else {
                Text(
                    isFailed
                        ? VelaL10n.tr("Failed", locale: locale)
                        : VelaL10n.tr("Pending", locale: locale)
                )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(isFailed ? colors.blocked : colors.inkTertiary)
            }

        case .started:
            if let threadId = item.threadId, let handlers {
                Button {
                    handlers.onSelectThread(threadId)
                } label: {
                    HStack(spacing: 3) {
                        Text(VelaL10n.tr("Open", locale: locale))
                            .font(.caption2.weight(.semibold))
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9, weight: .bold))
                    }
                    .foregroundStyle(colors.live)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(colors.liveSoft, in: Capsule())
                }
                .buttonStyle(.plain)
            } else {
                Text(VelaL10n.tr("Started", locale: locale))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.live)
            }

        case .dismissed:
            Text(VelaL10n.tr("Dismissed", locale: locale))
                .font(.caption2.weight(.medium))
                .foregroundStyle(colors.inkTertiary)
        }
    }

    private func statusPill(_ text: String, tone: Color, fill: Color) -> some View {
        Text(verbatim: text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tone)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(fill, in: Capsule())
    }

    private static func mapWireProposalStatus(_ status: ProjectThreadProposalStatus) -> String {
        switch status {
        case .pending: "pending"
        case .resolved: "started"
        case .dismissed: "dismissed"
        }
    }

    private static func mapCanonicalStatus(_ status: CanonicalProjectProposalStatus) -> String {
        status.rawValue
    }

    private func localizedStatus(_ key: String) -> String {
        switch key {
        case "started": VelaL10n.tr("Started", locale: locale)
        case "dismissed": VelaL10n.tr("Dismissed", locale: locale)
        case "partial": VelaL10n.tr("Partial", locale: locale)
        default: VelaL10n.tr("Pending", locale: locale)
        }
    }
}

private struct ProposalSummaryLine: View {
    let proposalId: String
    let summary: String
    let colors: VelaMonoColors
    let locale: Locale
    @Binding var expanded: Bool
    @State private var truncated = false

    private var hasNewline: Bool {
        summary.contains("\n")
    }

    private var showToggle: Bool {
        expanded || truncated || hasNewline
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: summary)
                .font(.caption)
                .foregroundStyle(colors.inkSecondary)
                .lineLimit(expanded ? nil : 1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background {
                    if !expanded {
                        GeometryReader { clampedGeo in
                            let clampedSize = clampedGeo.size
                            Text(verbatim: summary)
                                .font(.caption)
                                .lineLimit(nil)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(width: clampedSize.width, alignment: .leading)
                                .onGeometryChange(for: Bool.self) { fullGeo in
                                    clampedSize.width > 0 &&
                                        fullGeo.size.height > clampedSize.height + 1
                                } action: { isTruncated in
                                    truncated = isTruncated
                                }
                                .hidden()
                                .accessibilityHidden(true)
                        }
                    }
                }
            if showToggle {
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) {
                        expanded.toggle()
                    }
                } label: {
                    Text(
                        expanded
                            ? VelaL10n.tr("Less", locale: locale)
                            : VelaL10n.tr("More", locale: locale)
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.inkTertiary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projectProposalSummaryToggle_\(proposalId)")
            }
        }
    }
}

private struct ProposalPromptSheetView: View {
    let item: ProjectProposalCardView.DisplayItem

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @State private var copied = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let rawPrompt = item.prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let meta = [item.engine, item.machine.map { "ssh · \($0)" } ?? "local", item.branch]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: item.title)
                            .font(.headline)
                            .foregroundStyle(colors.ink)
                        if !meta.isEmpty {
                            Text(verbatim: meta)
                                .font(.caption.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }

                    Text(verbatim: rawPrompt)
                        .font(.footnote)
                        .foregroundStyle(colors.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(VelaL10n.tr("Worker prompt", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        UIPasteboard.general.string = rawPrompt
                        copied = true
                    } label: {
                        Text(
                            copied
                                ? VelaL10n.tr("Copied", locale: locale)
                                : VelaL10n.tr("Copy", locale: locale)
                        )
                    }
                    .disabled(rawPrompt.isEmpty)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(VelaL10n.tr("Done", locale: locale)) {
                        dismiss()
                    }
                }
            }
        }
    }
}

#endif
