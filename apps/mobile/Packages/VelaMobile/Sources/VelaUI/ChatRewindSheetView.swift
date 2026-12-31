import Foundation
import VelaProtocol

/// Honest 5-engine capability and preview-blocking rules for iOS 26 Rewind & Branch,
/// matching Desktop `herdr-message-actions.tsx` and `herdr-rewind-dialog.tsx`.
public enum HerdrRewindGating {
    private static let nativeRewindEngines: Set<String> = ["claude", "codex", "pi", "agy", "vela"]
    private static let remoteRewindEngines: Set<String> = ["claude", "codex", "pi", "agy"]
    private static let conversationResendEngines: Set<String> = ["claude", "codex", "pi", "agy"]
    private static let branchableEngines: Set<String> = ["claude", "codex", "pi"]

    public enum CheckpointBadgeKind: Equatable, Sendable {
        case codeAndChat
        case chatOnly
        case codeOnly
    }

    public static func normalizedEngine(_ engine: String?) -> String? {
        guard let raw = engine?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            !raw.isEmpty
        else { return nil }
        switch raw {
        case "claude-code": return "claude"
        case "antigravity": return "agy"
        default: return raw
        }
    }

    public static func isNativeRewindEngine(_ engine: String?, isLocal: Bool = true) -> Bool {
        guard let norm = normalizedEngine(engine) else { return false }
        return isLocal ? nativeRewindEngines.contains(norm) : remoteRewindEngines.contains(norm)
    }

    public static func isConversationResendEngine(_ engine: String?) -> Bool {
        guard let norm = normalizedEngine(engine) else { return false }
        return conversationResendEngines.contains(norm)
    }

    public static func isBranchableEngine(_ engine: String?) -> Bool {
        guard let norm = normalizedEngine(engine) else { return false }
        return branchableEngines.contains(norm)
    }

    public static func canOpenRewindSheet(
        engine: String?,
        isLocal: Bool,
        isLive: Bool
    ) -> Bool {
        isLive && isNativeRewindEngine(engine, isLocal: isLocal)
    }

    public static func canRewind(
        engine: String?,
        isLocal: Bool,
        isLive: Bool,
        isWorking: Bool,
        isBlocked: Bool
    ) -> Bool {
        isLive && !isWorking && !isBlocked && isNativeRewindEngine(engine, isLocal: isLocal)
    }

    public static func canConversationResend(
        engine: String?,
        isLocal: Bool,
        isLive: Bool,
        isWorking: Bool,
        isBlocked: Bool
    ) -> Bool {
        _ = isLocal
        return isLive && !isWorking && !isBlocked && isConversationResendEngine(engine)
    }

    public static func canBranch(
        engine: String?,
        isLocal: Bool,
        isLive: Bool,
        isWorking: Bool,
        isBlocked: Bool
    ) -> Bool {
        _ = isLocal
        return isLive && !isWorking && !isBlocked && isBranchableEngine(engine)
    }

    public static func expectsCodePreview(mode: HerdrRewindMode?, point: HerdrRewindPoint?) -> Bool {
        (mode == .both || mode == .code) && (point?.canRestoreCode == true)
    }

    public static func isNativeCodeRewindWithoutPreview(mode: HerdrRewindMode?, point: HerdrRewindPoint?) -> Bool {
        mode == .both && point != nil && point?.canRestoreCode == false
    }

    public static func checkpointBadgeKind(for point: HerdrRewindPoint) -> CheckpointBadgeKind {
        if point.modes.contains(.both) { return .codeAndChat }
        if point.modes.contains(.conversation) { return .chatOnly }
        return .codeOnly
    }
}

#if os(iOS)
import SwiftUI
import UIKit

/// Pluggable backend allowing `ProjectRewindSheetView` to reuse `ChatRewindSheetView` directly
/// with zero duplicated SwiftUI views while supporting Projects v3 RPCs and Main Channel notices.
struct RewindSheetBackend {
    let allowBranch: Bool
    let missingInitialPointMessage: String?
    let loadPoints: @MainActor () async throws -> (info: HerdrRewindInfo, infoNotice: String?)
    let preview: @MainActor (_ messageId: String) async throws -> HerdrRewindPreview
    let execute: @MainActor (_ messageId: String, _ mode: HerdrRewindMode) async throws -> String?
}

/// Native iOS 26 Mono + Liquid Glass Rewind & Branch sheet.
/// Wires `listRewindPoints`, `previewRewind`, `executeRewind`, and `branchSession`
/// (or a custom `RewindSheetBackend` for Projects v3 `Messages` mode).
public struct ChatRewindSheetView: View {
    private static let allModes: [HerdrRewindMode] = [.both, .conversation, .code]

    let session: BridgeSessionModel?
    let terminalAddress: String
    let initialMessageId: String?
    let backend: RewindSheetBackend?
    let onRewound: (_ terminal: HerdrTerminal, _ replacedTerminal: String?, _ restoredDraft: String?) -> Void
    let onBranched: (_ terminal: HerdrTerminal) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var isLoadingPoints = true
    @State private var info: HerdrRewindInfo?
    @State private var infoNotice: String?
    @State private var loadError: String?

    @State private var selectedPoint: HerdrRewindPoint?
    @State private var selectedMode: HerdrRewindMode?
    @State private var preview: HerdrRewindPreview?
    @State private var isLoadingPreview = false
    @State private var expandedFiles: Set<String> = []
    @State private var confirmCodeChanges = false

    @State private var isSubmitting = false
    @State private var isBranching = false
    @State private var submitError: String?

    public init(
        session: BridgeSessionModel,
        terminalAddress: String,
        initialMessageId: String? = nil,
        onRewound: @escaping (_ terminal: HerdrTerminal, _ replacedTerminal: String?, _ restoredDraft: String?) -> Void,
        onBranched: @escaping (_ terminal: HerdrTerminal) -> Void
    ) {
        self.session = session
        self.terminalAddress = terminalAddress
        self.initialMessageId = initialMessageId
        self.backend = nil
        self.onRewound = onRewound
        self.onBranched = onBranched
    }

    init(
        initialMessageId: String?,
        backend: RewindSheetBackend
    ) {
        self.session = nil
        self.terminalAddress = ""
        self.initialMessageId = initialMessageId
        self.backend = backend
        self.onRewound = { _, _, _ in }
        self.onBranched = { _ in }
    }

    private var newestFirstPoints: [HerdrRewindPoint] {
        (info?.points ?? []).reversed()
    }

    private var touchesCode: Bool {
        selectedMode == .both || selectedMode == .code
    }

    private var expectsCodePreview: Bool {
        HerdrRewindGating.expectsCodePreview(mode: selectedMode, point: selectedPoint)
    }

    private var isNativeCodeRewind: Bool {
        HerdrRewindGating.isNativeCodeRewindWithoutPreview(mode: selectedMode, point: selectedPoint)
    }

    private var codeFilesChanged: Int {
        expectsCodePreview ? (preview?.filesChanged ?? 0) : 0
    }

    private var needsCodeConfirm: Bool {
        expectsCodePreview && codeFilesChanged > 0
    }

    private var previewBlocked: Bool {
        expectsCodePreview && (isLoadingPreview || preview == nil || preview?.available != true || preview?.error != nil)
    }

    private var canBranchCurrentEngine: Bool {
        if let backend, !backend.allowBranch { return false }
        return HerdrRewindGating.isBranchableEngine(info?.agent)
    }

    private var canExecuteRewind: Bool {
        guard !isSubmitting, !isBranching, !isLoadingPoints, loadError == nil,
            let point = selectedPoint,
            let mode = selectedMode,
            point.modes.contains(mode),
            !previewBlocked
        else { return false }
        return !needsCodeConfirm || confirmCodeChanges
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if isLoadingPoints {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(VelaL10n.r("Loading checkpoints…"))
                                .font(.subheadline)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 36)
                    } else if let loadError {
                        errorNoticeCard(loadError, colors: colors)
                    } else if let point = selectedPoint {
                        selectedPointDetail(point, colors: colors)
                    } else {
                        checkpointPicker(colors: colors)
                    }

                    if let submitError {
                        errorNoticeCard(submitError, colors: colors)
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(canBranchCurrentEngine ? VelaL10n.r("Rewind & Branch") : VelaL10n.r("Rewind"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if selectedPoint != nil && newestFirstPoints.count > 1 && initialMessageId == nil {
                        Button(VelaL10n.r("Back")) {
                            selectedPoint = nil
                            preview = nil
                            confirmCodeChanges = false
                            submitError = nil
                        }
                        .disabled(isSubmitting || isBranching)
                    } else {
                        Button(VelaL10n.r("Cancel")) {
                            dismiss()
                        }
                        .disabled(isSubmitting || isBranching)
                    }
                }

                if let point = selectedPoint {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            Task { await performRewind(point: point) }
                        } label: {
                            if isSubmitting {
                                ProgressView().controlSize(.mini)
                            } else {
                                Text(VelaL10n.r("Rewind"))
                                    .font(.subheadline.weight(.semibold))
                            }
                        }
                        .disabled(!canExecuteRewind)
                        .accessibilityIdentifier("rewindExecuteButton")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .task {
            await loadPoints()
        }
        .accessibilityIdentifier("chatRewindSheet")
    }

    // MARK: - Step 1: Checkpoint Picker

    @ViewBuilder
    private func checkpointPicker(colors: VelaMonoColors) -> some View {
        if newestFirstPoints.isEmpty {
            ContentUnavailableView(
                VelaL10n.r("No Checkpoints Yet"),
                systemImage: "arrow.counterclockwise",
                description: Text(VelaL10n.r("Send at least one message before rewinding or branching this session."))
            )
            .padding(.vertical, 24)
        } else {
            Text(VelaL10n.r("Choose a prompt to rewind conversation or workspace files, or branch into a parallel session."))
                .font(.footnote)
                .foregroundStyle(colors.inkSecondary)

            VStack(spacing: 0) {
                ForEach(Array(newestFirstPoints.enumerated()), id: \.element.id) { idx, point in
                    Button {
                        selectPoint(point)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "arrow.counterclockwise")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)

                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: summarizePrompt(point.text))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)

                                HStack(spacing: 6) {
                                    let badgeKind = HerdrRewindGating.checkpointBadgeKind(for: point)
                                    let hasCode = badgeKind != .chatOnly
                                    let badgeLabel: LocalizedStringResource = switch badgeKind {
                                    case .codeAndChat: VelaL10n.r("Code + Chat")
                                    case .chatOnly: VelaL10n.r("Chat only")
                                    case .codeOnly: VelaL10n.r("Code only")
                                    }
                                    Text(badgeLabel)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(hasCode ? colors.live : colors.inkTertiary)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(hasCode ? colors.liveSoft : colors.surfaceSubtle, in: Capsule())

                                    if let time = point.time, !time.isEmpty {
                                        Text(verbatim: time)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(colors.inkTertiary)
                                            .lineLimit(1)
                                    }
                                }
                            }

                            Spacer(minLength: 4)

                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("rewindPoint_\(point.id)")

                    if idx < newestFirstPoints.count - 1 {
                        Divider().padding(.leading, 38)
                    }
                }
            }
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
        }
    }

    // MARK: - Step 2: Mode, Diff Preview & Branch

    private func selectedPointDetail(_ point: HerdrRewindPoint, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 5) {
                Text(VelaL10n.r("Target Prompt"))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkTertiary)
                Text(verbatim: point.text)
                    .font(.footnote)
                    .foregroundStyle(colors.ink)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )

            if let infoNotice, !infoNotice.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "info.circle")
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.top, 1)
                    Text(verbatim: infoNotice)
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(colors.hairline, lineWidth: 0.75)
                )
                .accessibilityIdentifier("projectRewindThreadsUntouchedNotice")
            }

            VStack(spacing: 8) {
                ForEach(Self.allModes, id: \.rawValue) { mode in
                    let available = point.modes.contains(mode)
                    let selected = selectedMode == mode
                    Button {
                        guard available, !isSubmitting else { return }
                        selectedMode = mode
                        confirmCodeChanges = false
                        submitError = nil
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                                .font(.subheadline)
                                .foregroundStyle(selected ? colors.ink : colors.inkTertiary)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: VelaL10n.rewindModeTitle(mode, locale: locale))
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(available ? colors.ink : colors.inkTertiary)
                                Text(verbatim: VelaL10n.rewindModeSubtitle(mode, available: available, agent: info?.agent, locale: locale))
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()
                        }
                        .padding(12)
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(selected ? colors.ink : colors.hairline, lineWidth: selected ? 1.2 : 0.75)
                        )
                        .opacity(available ? 1 : 0.55)
                    }
                    .buttonStyle(.plain)
                    .disabled(!available || isSubmitting)
                    .accessibilityIdentifier("rewindMode_\(mode.rawValue)")
                }
            }

            if touchesCode {
                codePreviewCard(point: point, colors: colors)
            }

            if needsCodeConfirm {
                Toggle(isOn: $confirmCodeChanges) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(VelaL10n.r("Restore \(codeFilesChanged) workspace files"))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(VelaL10n.r("This overwrites current edits in those files to match the selected checkpoint."))
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
                .tint(colors.blocked)
                .padding(12)
                .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(colors.blockedRing, lineWidth: 0.75)
                )
                .accessibilityIdentifier("rewindConfirmCodeToggle")
            }

            if canBranchCurrentEngine {
                Button {
                    Task { await performBranch(point: point) }
                } label: {
                    HStack(spacing: 8) {
                        if isBranching {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.subheadline.weight(.semibold))
                        }
                        Text(VelaL10n.r("Branch into New Session"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundStyle(colors.ink)
                    .frame(maxWidth: .infinity, minHeight: 42)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(colors.hairlineStrong, lineWidth: 0.75)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting || isBranching)
                .accessibilityIdentifier("rewindBranchButton")
            }
        }
    }

    private func codePreviewCard(point: HerdrRewindPoint, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if isNativeCodeRewind {
                Text(VelaL10n.r("Antigravity reverts both conversation and its own file edits directly. No Git diff preview is available for this checkpoint."))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
            } else if isLoadingPreview {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini)
                    Text(VelaL10n.r("Computing workspace diff…"))
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                }
            } else if let preview, preview.available, preview.error == nil {
                if preview.filesChanged == 0 {
                    Text(VelaL10n.r("No workspace file changes to restore for this checkpoint."))
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    HStack(spacing: 8) {
                        Text(VelaL10n.r("\(preview.filesChanged) files changed"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if preview.insertions > 0 {
                            Text(verbatim: "+\(preview.insertions)")
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(colors.live)
                        }
                        if preview.deletions > 0 {
                            Text(verbatim: "−\(preview.deletions)")
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(colors.blocked)
                        }
                    }

                    ForEach(preview.files) { file in
                        let isExpanded = expandedFiles.contains(file.path)
                        VStack(alignment: .leading, spacing: 0) {
                            Button {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    if isExpanded { expandedFiles.remove(file.path) }
                                    else { expandedFiles.insert(file.path) }
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                        .font(.system(size: 9, weight: .bold))
                                        .foregroundStyle(colors.inkTertiary)
                                    Text(verbatim: file.path)
                                        .font(.caption.monospaced().weight(.medium))
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer(minLength: 4)
                                    if file.added > 0 {
                                        Text(verbatim: "+\(file.added)")
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(colors.live)
                                    }
                                    if file.removed > 0 {
                                        Text(verbatim: "−\(file.removed)")
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(colors.blocked)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if isExpanded && !file.rows.isEmpty {
                                Divider()
                                ScrollView(.horizontal, showsIndicators: false) {
                                    VStack(alignment: .leading, spacing: 1) {
                                        ForEach(Array(file.rows.prefix(60).enumerated()), id: \.offset) { _, row in
                                            let prefix = row.op == .add ? "+" : (row.op == .remove ? "-" : " ")
                                            let tint = row.op == .add ? colors.live : (row.op == .remove ? colors.blocked : colors.inkSecondary)
                                            Text(verbatim: "\(prefix)\(row.text)")
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(tint)
                                                .fixedSize(horizontal: true, vertical: false)
                                        }
                                    }
                                    .padding(8)
                                }
                                .background(colors.surfaceSubtle)
                            }
                        }
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                    }
                }
            } else {
                Text(verbatim: preview?.error ?? VelaL10n.tr("No code checkpoint available for this turn.", locale: locale))
                    .font(.caption)
                    .foregroundStyle(colors.blocked)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func errorNoticeCard(_ message: String, colors: VelaMonoColors) -> some View {
        Text(verbatim: message)
            .font(.caption.weight(.medium))
            .foregroundStyle(colors.blocked)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    // MARK: - Actions

    private func summarizePrompt(_ raw: String) -> String {
        let single = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return single.isEmpty ? VelaL10n.tr("Checkpoint", locale: locale) : single
    }

    private func loadPoints() async {
        isLoadingPoints = true
        loadError = nil
        do {
            let fetched: HerdrRewindInfo
            if let backend {
                let res = try await backend.loadPoints()
                fetched = res.info
                infoNotice = res.infoNotice
            } else if let session {
                fetched = try await session.listRewindPoints(terminal: terminalAddress)
            } else {
                isLoadingPoints = false
                loadError = VelaL10n.tr("Rewind is not supported for this session.", locale: locale)
                return
            }
            info = fetched
            isLoadingPoints = false
            if !fetched.supported {
                loadError = fetched.reason ?? VelaL10n.tr("Rewind is not supported for this session.", locale: locale)
                return
            }
            if let initialMessageId {
                if let hit = fetched.points.first(where: { $0.id == initialMessageId }) {
                    selectPoint(hit)
                } else if let missingMsg = backend?.missingInitialPointMessage {
                    loadError = missingMsg
                }
            }
        } catch is CancellationError {
            return
        } catch {
            isLoadingPoints = false
            loadError = error.localizedDescription
        }
    }

    private func selectPoint(_ point: HerdrRewindPoint) {
        selectedPoint = point
        selectedMode = point.modes.first
        confirmCodeChanges = false
        submitError = nil
        preview = nil
        expandedFiles = []
        guard point.canRestoreCode else {
            isLoadingPreview = false
            return
        }
        isLoadingPreview = true
        Task {
            do {
                let res: HerdrRewindPreview
                if let backend {
                    res = try await backend.preview(point.id)
                } else if let session {
                    res = try await session.previewRewind(terminal: terminalAddress, messageId: point.id)
                } else {
                    isLoadingPreview = false
                    return
                }
                guard selectedPoint?.id == point.id else { return }
                preview = res
                if let firstPath = res.files.first?.path {
                    expandedFiles = [firstPath]
                }
                isLoadingPreview = false
            } catch is CancellationError {
                return
            } catch {
                guard selectedPoint?.id == point.id else { return }
                preview = HerdrRewindPreview(
                    available: false,
                    filesChanged: 0,
                    insertions: 0,
                    deletions: 0,
                    files: [],
                    error: error.localizedDescription
                )
                isLoadingPreview = false
            }
        }
    }

    private func performRewind(point: HerdrRewindPoint) async {
        guard canExecuteRewind, let mode = selectedMode else { return }
        isSubmitting = true
        submitError = nil
        defer { isSubmitting = false }
        do {
            if let backend {
                if let errMsg = try await backend.execute(point.id, mode) {
                    submitError = errMsg
                } else {
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    dismiss()
                }
                return
            }
            guard let session else { return }
            let result = try await session.executeRewind(
                HerdrRewindInput(terminal: terminalAddress, messageId: point.id, mode: mode)
            )
            switch result {
            case .ok(let appliedMode, let terminal, let replacedTerminal, _, let text, _):
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
                let restoredDraft = (appliedMode == .both || appliedMode == .conversation) ? text : nil
                onRewound(terminal, replacedTerminal, restoredDraft)
            case .error(_, let message):
                submitError = message
            }
        } catch is CancellationError {
            return
        } catch {
            submitError = error.localizedDescription
        }
    }

    private func performBranch(point: HerdrRewindPoint) async {
        guard let session, !isSubmitting, !isBranching else { return }
        isBranching = true
        submitError = nil
        defer { isBranching = false }
        do {
            let result = try await session.branchSession(
                HerdrBranchInput(terminal: terminalAddress, messageId: point.id, mode: .after)
            )
            switch result {
            case .ok(let terminal, _, _):
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
                onBranched(terminal)
            case .error(_, let message):
                submitError = message
            }
        } catch is CancellationError {
            return
        } catch {
            submitError = error.localizedDescription
        }
    }
}
#endif
