#if os(iOS)
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import VelaProtocol

struct PendingChatAttachment: Identifiable, Equatable, Sendable {
    let id = UUID()
    let name: String
    let data: Data
}

/// Floating Liquid Glass Single Composer with `/` Slash Commands & Skills popover,
/// Photos/Files attachments (`herdr.put` <= 8 MiB), compact `[ Model · Effort ]` & `[ Mode ]` chips,
/// Context Usage Ring (vermilion >= 80%), and Send / Stop (`interrupt`) orb.
struct ChatComposerView: View {
    @Binding var draft: String
    @Binding var attachments: [PendingChatAttachment]
    let slashItems: [HerdrSlashMenuItem]
    let supportsSideChat: Bool
    let supportsModelControl: Bool
    let isWorking: Bool
    let isSending: Bool
    let isConnected: Bool
    let modelLabel: String?
    let effortLabel: String?
    let modeLabel: String?
    let contextUsage: HerdrContextUsage?
    let composerError: String?
    var placeholder: LocalizedStringResource? = nil
    var inputIdentifier: String = "chatComposerInput"
    var sendIdentifier: String = "composerSendButton"
    var hasScheduledSend: Bool = false
    var replyChips: [String] = []
    var onSendReplyChip: ((String) -> Void)? = nil
    var onEditReplyChip: ((String) -> Void)? = nil
    var editingBanner: LocalizedStringResource? = nil
    var onCancelEdit: (() -> Void)? = nil
    var onSteer: (() -> Void)? = nil
    let onSend: () -> Void
    let onInterrupt: () -> Void
    let onOpenModelSheet: () -> Void
    var onOpenScheduleSheet: (() -> Void)? = nil
    let onSelectSlashItem: (HerdrSlashMenuItem) -> Void
    let onTapBtw: () -> Void
    let onAttachmentError: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var showingPhotosPicker = false
    @State private var showingFileImporter = false
    @State private var nextPhotoIndex = 1

    private var activeSuggestions: [HerdrSlashMenuItem] {
        HerdrSlashCommandHelper.activeSlashSuggestions(draft: draft, items: slashItems) ?? []
    }

    private var canSend: Bool {
        isConnected
            && !isSending
            && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 8) {
            if !activeSuggestions.isEmpty {
                slashPopover(colors: colors)
            }

            if !replyChips.isEmpty,
                !isWorking,
                draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                attachments.isEmpty,
                let onSendReplyChip,
                let onEditReplyChip
            {
                ChatReplyChipsView(
                    chips: replyChips,
                    disabled: !isConnected || isSending,
                    onSend: onSendReplyChip,
                    onEdit: onEditReplyChip
                )
            }

            if let composerError, !composerError.isEmpty {
                Text(composerError)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            VStack(spacing: 8) {
                if let editingBanner {
                    HStack(spacing: 8) {
                        Image(systemName: "pencil")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(editingBanner)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let onCancelEdit {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onCancelEdit()
                            } label: {
                                Text(VelaL10n.r("Cancel"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("composerCancelEditButton")
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("composerEditingBanner")
                }

                if !attachments.isEmpty {
                    attachmentsRow(colors: colors)
                }

                controlChipsRow(colors: colors)

                HStack(alignment: .bottom, spacing: 8) {
                    Menu {
                        Button {
                            showingPhotosPicker = true
                        } label: {
                            Label(VelaL10n.r("Photo Library"), systemImage: "photo.on.rectangle")
                        }
                        Button {
                            showingFileImporter = true
                        } label: {
                            Label(VelaL10n.r("Choose File"), systemImage: "doc")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(colors.inkSecondary)
                            .frame(width: 34, height: 34)
                            .background(colors.surfaceSubtle, in: Circle())
                    }
                    .accessibilityLabel(VelaL10n.r("Attach photo or file"))
                    .accessibilityIdentifier("composerAttachMenu")

                    TextField(placeholder ?? VelaL10n.r("Message or /command…"), text: $draft, axis: .vertical)
                        .lineLimit(1...6)
                        .font(.callout)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .accessibilityIdentifier(inputIdentifier)

                    if isWorking && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty {
                        Button {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            onInterrupt()
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(colors.onProminent)
                                .frame(width: 36, height: 36)
                                .background(colors.blocked, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(VelaL10n.r("Interrupt agent"))
                        .accessibilityIdentifier("composerInterruptButton")
                    } else {
                        if isWorking, let onSteer, canSend {
                            Button {
                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                UIApplication.shared.sendAction(
                                    #selector(UIResponder.resignFirstResponder),
                                    to: nil,
                                    from: nil,
                                    for: nil
                                )
                                onSteer()
                            } label: {
                                Text(VelaL10n.r("Steer"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .padding(.horizontal, 10)
                                    .frame(height: 36)
                                    .background(colors.surfaceSubtle, in: Capsule())
                                    .overlay(
                                        Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("composerSteerButton")
                        }

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            UIApplication.shared.sendAction(
                                #selector(UIResponder.resignFirstResponder),
                                to: nil,
                                from: nil,
                                for: nil
                            )
                            onSend()
                        } label: {
                            Group {
                                if isSending {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(colors.onProminent)
                                } else {
                                    Image(systemName: "arrow.up")
                                        .font(.subheadline.weight(.bold))
                                }
                            }
                            .foregroundStyle(canSend ? colors.onProminent : colors.inkTertiary)
                            .frame(width: 36, height: 36)
                            .background(canSend ? colors.prominentFill : colors.surfaceSubtle, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .accessibilityLabel(VelaL10n.r("Send message"))
                        .accessibilityIdentifier(sendIdentifier)
                    }
                }
            }
            .padding(10)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .stroke(colors.hairlineStrong, lineWidth: 0.75)
            )
            .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.4 : 0.07), radius: 12, y: 4)
        }
        .photosPicker(
            isPresented: $showingPhotosPicker,
            selection: $selectedPhotos,
            maxSelectionCount: 4,
            matching: .images
        )
        .onChange(of: selectedPhotos) { _, items in
            guard !items.isEmpty else { return }
            let picked = items
            selectedPhotos = []
            Task { await loadPhotoItems(picked) }
        }
        .fileImporter(
            isPresented: $showingFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls):
                loadFileURLs(urls)
            case .failure(let error):
                onAttachmentError(error.localizedDescription)
            }
        }
    }

    private func slashPopover(colors: VelaMonoColors) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(Array(activeSuggestions.prefix(6).enumerated()), id: \.element.id) { idx, item in
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectSlashItem(item)
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(verbatim: "/\(item.name)")
                                        .font(.footnote.monospaced().weight(.bold))
                                        .foregroundStyle(colors.ink)
                                    if let hint = VelaL10n.slashArgumentHint(item.argumentHint) {
                                        Text(hint)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(colors.inkTertiary)
                                    }
                                }
                                let desc = VelaL10n.slashCommandDescription(item)
                                if !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(colors.inkSecondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 6)
                            Text(item.opensTerminal ? ">_" : VelaL10n.slashCategoryLabel(item.category))
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(item.opensTerminal ? colors.live : colors.inkTertiary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(colors.surfaceSubtle, in: Capsule())
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("slashItem_\(item.name)")

                    if idx < min(activeSuggestions.count, 6) - 1 {
                        Divider().padding(.leading, 12)
                    }
                }
            }
        }
        .frame(maxHeight: 220)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("slashCommandPopover")
    }

    private func controlChipsRow(colors: VelaMonoColors) -> some View {
        HStack(spacing: 5) {
            if supportsModelControl {
                Button(action: onOpenModelSheet) {
                    HStack(spacing: 4) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 10, weight: .semibold))
                        Text(modelChipTitle)
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .layoutPriority(0)
                .accessibilityIdentifier("composerModelChip")
            } else if modelLabel != nil || effortLabel != nil {
                Text(modelChipTitle)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .layoutPriority(0)
                    .accessibilityIdentifier("composerModelChip")
            }

            if let modeLabel, !modeLabel.isEmpty {
                Button(action: onOpenModelSheet) {
                    Text(modeLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .accessibilityIdentifier("composerModeChip")
            }

            Spacer(minLength: 2)

            if let onOpenScheduleSheet {
                Button(action: onOpenScheduleSheet) {
                    Image(systemName: hasScheduledSend ? "clock.fill" : "clock")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(hasScheduledSend ? colors.live : colors.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(hasScheduledSend ? colors.liveSoft : colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(2)
                .accessibilityLabel(VelaL10n.r("Schedule send"))
                .accessibilityIdentifier("composerScheduleChip")
            }

            if supportsSideChat {
                Button(action: onTapBtw) {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 10, weight: .bold))
                        Text(verbatim: "/btw")
                            .font(.caption2.monospaced().weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(2)
                .accessibilityIdentifier("composerBtwChip")
            }

            if let usage = contextUsage, let fraction = HerdrChatHelpers.contextUsageFraction(usage) {
                ContextUsageRingView(usage: usage, fraction: fraction)
                    .fixedSize(horizontal: true, vertical: false)
                    .layoutPriority(2)
            }
        }
    }

    private func attachmentsRow(colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(attachments) { attachment in
                    HStack(spacing: 5) {
                        Image(systemName: "paperclip")
                            .font(.caption2)
                        Text(attachment.name)
                            .font(.caption2.monospaced())
                            .lineLimit(1)
                            .frame(maxWidth: 130, alignment: .leading)
                        Button {
                            attachments.removeAll { $0.id == attachment.id }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption2)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(VelaL10n.r("Remove \(attachment.name)"))
                    }
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                }
            }
        }
    }

    private var modelChipTitle: String {
        let localizedEffort = effortLabel.flatMap { $0.isEmpty ? nil : VelaL10n.effortLabel($0) }
        let parts = [modelLabel, localizedEffort].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? VelaL10n.tr("Model") : parts.joined(separator: " · ")
    }

    @MainActor
    private func loadPhotoItems(_ items: [PhotosPickerItem]) async {
        for item in items {
            do {
                if let data = try await item.loadTransferable(type: Data.self) {
                    guard data.count <= HerdrLabels.maxPutBytes else {
                        onAttachmentError(VelaL10n.tr("Selected photo exceeds the 8 MiB limit."))
                        continue
                    }
                    let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
                    let seq = nextPhotoIndex
                    nextPhotoIndex += 1
                    let name = HerdrChatHelpers.sanitizePutFilename("photo-\(seq).\(ext)")
                    attachments.append(PendingChatAttachment(name: name, data: data))
                }
            } catch {
                onAttachmentError(error.localizedDescription)
            }
        }
    }

    private func loadFileURLs(_ urls: [URL]) {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                guard data.count <= HerdrLabels.maxPutBytes else {
                    let filename = url.lastPathComponent
                    onAttachmentError(VelaL10n.tr("'\(filename)' exceeds the 8 MiB limit."))
                    continue
                }
                let safeName = HerdrChatHelpers.sanitizePutFilename(url.lastPathComponent)
                attachments.append(PendingChatAttachment(name: safeName, data: data))
            } catch {
                onAttachmentError(error.localizedDescription)
            }
        }
    }
}

/// Compact Context Usage Ring shifting cleanly to signal vermilion at >= 80%.
struct ContextUsageRingView: View {
    let usage: HerdrContextUsage
    let fraction: Double

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isHigh = HerdrChatHelpers.isContextUsageHigh(usage)
        let tint = isHigh ? colors.blocked : colors.live
        let pct = Int((fraction * 100).rounded())

        HStack(spacing: 4) {
            ZStack {
                Circle()
                    .stroke(colors.hairlineStrong, lineWidth: 2)
                Circle()
                    .trim(from: 0, to: CGFloat(fraction))
                    .stroke(tint, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 14, height: 14)

            Text(VelaL10n.formatPercent(pct))
                .font(.caption2.monospaced().weight(.semibold))
                .foregroundStyle(isHigh ? colors.blocked : colors.inkSecondary)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(isHigh ? colors.blockedSoft : colors.surfaceSubtle, in: Capsule())
        .accessibilityLabel(VelaL10n.r("Context usage \(pct) percent"))
        .accessibilityIdentifier("contextUsageRing")
    }
}
#endif
