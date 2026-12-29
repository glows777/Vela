#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Quiet Mono hairline queue bar rendered above `ChatComposerView` when a terminal has waiting
/// messages in either Vela's follow-up queue or `claude` / `agy`'s native TUI waiting queue.
struct ChatQueueBarView: View {
    let queue: HerdrTerminalQueueState
    let isWorking: Bool
    let isBlocked: Bool
    let isBusy: Bool
    let onSendNow: (String?) -> Void
    let onEdit: (String) -> Void
    let onRemove: (String) -> Void
    let onClear: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    private func condensedPreview(for item: HerdrQueuedItemSummary) -> String {
        let condensed = item.text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if !condensed.isEmpty { return condensed }
        if let firstName = item.attachments.first?.name, !firstName.isEmpty { return firstName }
        if !item.attachments.isEmpty {
            return VelaL10n.queueAttachmentBadgeLabel(item.attachments, locale: locale).label
        }
        return VelaL10n.tr("Queued message", locale: locale)
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isAlert =
            queue.paused &&
            ((queue.pausedReason == .blocked && isBlocked) || queue.pausedReason == .error)
        let headerTitle = VelaL10n.queueHeaderTitle(queue, isBlocked: isBlocked, locale: locale)
        let showClear = HerdrQueueHelpers.shouldShowClear(in: queue)
        let showOrdinal = queue.items.count > 1

        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: queue.paused ? "pause.fill" : "list.number")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isAlert ? colors.blocked : colors.inkSecondary)

                Text(verbatim: headerTitle)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isAlert ? colors.blocked : colors.inkSecondary)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if queue.paused {
                    Button {
                        guard !isBusy, !isBlocked else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSendNow(nil)
                    } label: {
                        HStack(spacing: 4) {
                            if isBusy {
                                ProgressView().controlSize(.mini)
                            }
                            Text(VelaL10n.r("Send now"))
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(colors.onProminent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(colors.prominentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || isBlocked)
                    .opacity(isBusy || isBlocked ? 0.45 : 1)
                    .accessibilityIdentifier("queueHeaderSendNowButton")
                }

                if showClear {
                    Button {
                        guard !isBusy else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onClear()
                    } label: {
                        Text(VelaL10n.r("Clear"))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("queueHeaderClearButton")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(colors.surfaceSubtle)

            Divider()
                .overlay(colors.hairline)

            VStack(spacing: 0) {
                ForEach(Array(queue.items.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        Divider()
                            .overlay(colors.hairline)
                    }
                    queueRow(
                        item: item,
                        index: index,
                        showOrdinal: showOrdinal,
                        colors: colors
                    )
                }
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(isAlert ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("chatQueueBar")
    }

    @ViewBuilder
    private func queueRow(
        item: HerdrQueuedItemSummary,
        index: Int,
        showOrdinal: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let isNative = item.native == true
        let canSend = HerdrQueueHelpers.canSendItemNow(
            item,
            isBlocked: isBlocked,
            isWorking: isWorking,
            isBusy: isBusy
        )
        let canEdit = HerdrQueueHelpers.canEditItem(
            item,
            isBlocked: isBlocked,
            isBusy: isBusy
        )
        let preview = condensedPreview(for: item)

        HStack(spacing: 8) {
            if showOrdinal {
                Text(verbatim: "\(index + 1)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(colors.inkTertiary)
            }

            Text(verbatim: preview)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.ink)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)

            if !item.attachments.isEmpty {
                let badge = VelaL10n.queueAttachmentBadgeLabel(item.attachments, locale: locale)
                HStack(spacing: 3) {
                    Image(systemName: badge.allImages ? "photo" : "paperclip")
                        .font(.system(size: 9, weight: .semibold))
                    Text(verbatim: badge.label)
                        .font(.caption2.monospacedDigit())
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(colors.surfaceSubtle, in: Capsule())
            }

            Button {
                guard canSend else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onSendNow(item.id)
            } label: {
                Text(isNative || !isWorking ? VelaL10n.r("Send now") : VelaL10n.r("Steer"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(colors.surfaceSubtle, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.45)
            .accessibilityIdentifier("queueItemSendNow-\(item.id)")

            Button {
                guard canEdit else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onEdit(item.id)
            } label: {
                Image(systemName: "pencil")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .frame(width: 24, height: 24)
                    .background(colors.surfaceSubtle, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(!canEdit)
            .opacity(canEdit ? 1 : 0.4)
            .accessibilityLabel(VelaL10n.r("Edit queued message"))
            .accessibilityIdentifier("queueItemEdit-\(item.id)")

            if !isNative {
                Button {
                    guard !isBusy else { return }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onRemove(item.id)
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colors.inkSecondary)
                        .frame(width: 24, height: 24)
                        .background(colors.surfaceSubtle, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .opacity(isBusy ? 0.4 : 1)
                .accessibilityLabel(VelaL10n.r("Remove queued message"))
                .accessibilityIdentifier("queueItemRemove-\(item.id)")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}
#endif
