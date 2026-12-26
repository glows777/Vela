#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Quiet Mono banner shown above the composer whenever a terminal has a pending Scheduled Send.
struct ChatScheduledSendBanner: View {
    let scheduled: HerdrScheduledSend
    let isBusy: Bool
    let onEdit: () -> Void
    let onSendNow: () -> Void
    let onCancel: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    private var formattedTime: String {
        let date = Date(timeIntervalSince1970: Double(scheduled.sendAt) / 1000.0)
        let cal = Calendar.current
        if cal.isDateInToday(date) {
            return date.formatted(.dateTime.hour().minute().locale(locale))
        }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(locale))
    }

    private var condensedPrompt: String {
        scheduled.text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let hasError = scheduled.lastError?.isEmpty == false

        HStack(spacing: 8) {
            Image(systemName: hasError ? "exclamationmark.circle.fill" : "clock")
                .font(.caption.weight(.semibold))
                .foregroundStyle(hasError ? colors.blocked : colors.live)

            Button(action: onEdit) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(VelaL10n.r("Scheduled · \(formattedTime)"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(hasError ? colors.blocked : colors.inkSecondary)
                    Text(verbatim: condensedPrompt)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isBusy)

            Button {
                guard !isBusy else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onSendNow()
            } label: {
                HStack(spacing: 4) {
                    if isBusy {
                        ProgressView().controlSize(.mini)
                    }
                    Text(VelaL10n.r("Send now"))
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(colors.ink)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(colors.surfaceSubtle, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isBusy)
            .accessibilityIdentifier("scheduledSendNowButton")

            Button {
                guard !isBusy else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onCancel()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkSecondary)
                    .frame(width: 24, height: 24)
                    .background(colors.surfaceSubtle, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(isBusy)
            .accessibilityLabel(VelaL10n.r("Cancel scheduled send"))
            .accessibilityIdentifier("scheduledSendCancelButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(hasError ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("chatScheduledSendBanner")
    }
}

/// Native iOS 26 sheet for creating or editing a Scheduled Send (`setScheduledSend`).
struct ChatScheduledSendSheetView: View {
    private static let quickOffsetMinutes = [15, 30, 60, 120, 300]

    let session: BridgeSessionModel
    let terminalAddress: String
    let existing: HerdrScheduledSend?
    let initialDraft: String
    let onSaved: (_ scheduled: HerdrScheduledSend, _ consumedDraft: Bool) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var promptText: String
    @State private var sendDate: Date
    @State private var seededFromDraft: Bool
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(
        session: BridgeSessionModel,
        terminalAddress: String,
        existing: HerdrScheduledSend?,
        initialDraft: String,
        onSaved: @escaping (_ scheduled: HerdrScheduledSend, _ consumedDraft: Bool) -> Void
    ) {
        self.session = session
        self.terminalAddress = terminalAddress
        self.existing = existing
        self.initialDraft = initialDraft
        self.onSaved = onSaved

        let trimmedDraft = initialDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if let existing {
            _promptText = State(initialValue: existing.text)
            _seededFromDraft = State(initialValue: false)
            let existingDate = Date(timeIntervalSince1970: Double(existing.sendAt) / 1000.0)
            _sendDate = State(initialValue: max(existingDate, Date().addingTimeInterval(60)))
        } else if !trimmedDraft.isEmpty {
            _promptText = State(initialValue: trimmedDraft)
            _seededFromDraft = State(initialValue: true)
            _sendDate = State(initialValue: Date().addingTimeInterval(3600))
        } else {
            _promptText = State(initialValue: VelaL10n.tr("Continue"))
            _seededFromDraft = State(initialValue: false)
            _sendDate = State(initialValue: Date().addingTimeInterval(3600))
        }
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Message")) {
                    TextField(VelaL10n.r("Message to send later…"), text: $promptText, axis: .vertical)
                        .lineLimit(3...8)
                        .accessibilityIdentifier("scheduledPromptInput")
                }

                Section(VelaL10n.r("Send Time")) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(Self.quickOffsetMinutes, id: \.self) { mins in
                                Button {
                                    sendDate = Date().addingTimeInterval(Double(mins) * 60)
                                    errorMessage = nil
                                } label: {
                                    Text(verbatim: VelaL10n.scheduleOffsetLabel(minutes: mins, locale: locale))
                                        .font(.caption.monospaced().weight(.semibold))
                                        .foregroundStyle(colors.ink)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(colors.surfaceSubtle, in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("scheduleOffset_\(mins)")
                            }
                        }
                        .padding(.vertical, 2)
                    }

                    DatePicker(
                        VelaL10n.r("Deliver at"),
                        selection: $sendDate,
                        in: Date().addingTimeInterval(30)...,
                        displayedComponents: [.date, .hourAndMinute]
                    )
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.caption)
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Schedule Send"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await saveSchedule() }
                    } label: {
                        if isSaving {
                            ProgressView().controlSize(.mini)
                        } else {
                            Text(VelaL10n.r("Schedule"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isSaving || promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("scheduledSaveButton")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .accessibilityIdentifier("chatScheduledSendSheet")
    }

    private func saveSchedule() async {
        let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let sendAtMs = Int(sendDate.timeIntervalSince1970 * 1000)
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }
        do {
            let saved = try await session.setScheduledSend(
                HerdrSetScheduledSendInput(terminal: terminalAddress, text: trimmed, sendAt: sendAtMs)
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onSaved(saved, seededFromDraft)
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
