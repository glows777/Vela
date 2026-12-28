#if os(iOS)
import SwiftUI
import VelaProtocol

/// In-chat find bar (`ChatStageView`).
struct ChatStageFindBar: View {
    @Binding var findQuery: String
    @Binding var activeMatchIndex: Int
    @Binding var showFindBar: Bool
    let matchCount: Int

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(colors.inkTertiary)
            TextField(VelaL10n.r("Find in conversation…"), text: $findQuery)
                .font(.callout)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("chatFindInput")
                .onChange(of: findQuery) { _, _ in
                    activeMatchIndex = 0
                }

            if !findQuery.isEmpty {
                Text(verbatim: matchCount == 0 ? "0/0" : "\(activeMatchIndex + 1)/\(matchCount)")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                Button {
                    guard matchCount > 0 else { return }
                    activeMatchIndex = (activeMatchIndex - 1 + matchCount) % matchCount
                } label: {
                    Image(systemName: "chevron.up").font(.caption.weight(.bold))
                }
                .buttonStyle(.plain)

                Button {
                    guard matchCount > 0 else { return }
                    activeMatchIndex = (activeMatchIndex + 1) % matchCount
                } label: {
                    Image(systemName: "chevron.down").font(.caption.weight(.bold))
                }
                .buttonStyle(.plain)
            }

            Button(VelaL10n.r("Done")) {
                findQuery = ""
                showFindBar = false
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(colors.ink)
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(colors.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
        .accessibilityIdentifier("chatFindBar")
    }
}

/// Quiet sleeping / waking status banner for 0-PTY auto-slept terminals.
struct ChatSleepStatusBanner: View {
    let isWaking: Bool
    let onWakeNow: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 8) {
            if isWaking {
                ProgressView().controlSize(.mini)
            } else {
                Image(systemName: "moon.zzz")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
            }
            Text(isWaking ? VelaL10n.r("Waking session…") : VelaL10n.r("Session sleeping — tap Wake or send a message to resume"))
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.inkSecondary)
                .lineLimit(2)
            Spacer(minLength: 4)
            if !isWaking {
                Button(VelaL10n.r("Wake"), action: onWakeNow)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chatWakeSessionButton")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .accessibilityIdentifier("chatSleepStatusBanner")
    }
}

/// Calm muted rate-limit `Snoozed` status banner with live `monospacedDigit()` countdown
/// and inline `Resume now` / `Cancel` actions.
struct ChatSnoozeStatusBanner: View {
    let snooze: HerdrSnoozeState
    let session: BridgeSessionModel
    let onError: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var isBusy = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        TimelineView(.periodic(from: .now, by: 1)) { context in
            let summary = VelaL10n.formatSnoozeBannerTitle(
                resumeAtMs: snooze.resumeAtMs,
                lastError: snooze.lastError,
                now: context.date,
                locale: locale
            )
            HStack(spacing: 8) {
                Image(systemName: "moon")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: summary)
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if let detail = snooze.lastError ?? snooze.detail, !detail.isEmpty {
                        Text(verbatim: detail)
                            .font(.caption2)
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    runAction { _ = try await session.resumeSnoozedNow(terminal: snooze.terminal) }
                } label: {
                    Text(VelaL10n.r("Resume now"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(colors.surfaceSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .accessibilityIdentifier("chatSnoozeResumeNowButton")

                Button {
                    runAction { _ = try await session.cancelSnooze(terminal: snooze.terminal) }
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colors.inkSecondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .accessibilityLabel(VelaL10n.r("Cancel snooze"))
                .accessibilityIdentifier("chatSnoozeCancelButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .accessibilityIdentifier("chatSnoozeStatusBanner")
        }
    }

    private func runAction(_ work: @escaping @Sendable () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        Task {
            defer { isBusy = false }
            do {
                try await work()
            } catch {
                onError(error.localizedDescription)
            }
        }
    }
}

/// Calm recovery banner rendered when a live coding agent has abnormally exited
/// back to a bare interactive shell (`snapshot.disconnected[address]`).
struct ChatDisconnectedBanner: View {
    private static let resumableEngines: Set<String> = ["claude", "codex", "agy", "pi", "vela"]

    let terminal: HerdrTerminal
    let disconnected: HerdrDisconnectedInfo
    let session: BridgeSessionModel
    var compact: Bool = false
    let onOpenTerminal: (() -> Void)?
    let onReconnected: (HerdrTerminal) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var isReconnecting = false
    @State private var errorMessage: String?

    private var canReconnect: Bool {
        let normalized = HerdrEngine.normalize(disconnected.agent) ?? terminal.normalizedEngine
        guard let normalized, Self.resumableEngines.contains(normalized) else { return false }
        if let sid = disconnected.sessionId, !sid.isEmpty { return true }
        if let labelSid = terminal.labels[HerdrLabels.session]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !labelSid.isEmpty
        {
            return true
        }
        return false
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let title = VelaL10n.formatDisconnectedTitle(agent: disconnected.agent, locale: locale)

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                if isReconnecting {
                    ProgressView().controlSize(.mini).padding(.top, 2)
                } else {
                    Image(systemName: "bolt.slash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.blocked)
                        .padding(.top, 2)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(verbatim: disconnected.reason)
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(compact ? 1 : 2)
                    if !compact, let command = disconnected.command, !command.isEmpty {
                        Text(verbatim: command)
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)
            }

            HStack(spacing: 8) {
                if canReconnect {
                    Button {
                        triggerReconnect()
                    } label: {
                        HStack(spacing: 5) {
                            if isReconnecting {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.bold))
                            }
                            Text(
                                isReconnecting
                                    ? VelaL10n.r("Reconnecting…", locale: locale)
                                    : VelaL10n.r("Reconnect", locale: locale)
                            )
                            .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(colors.onProminent)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(colors.prominentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isReconnecting)
                    .accessibilityIdentifier("chatDisconnectedReconnectButton")
                }

                if let onOpenTerminal {
                    Button(action: onOpenTerminal) {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.caption2.weight(.semibold))
                            Text(VelaL10n.r("Open Terminal", locale: locale))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colors.surfaceSubtle, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isReconnecting)
                    .accessibilityIdentifier("chatDisconnectedOpenTerminalButton")
                }
            }

            if let errorMessage, !errorMessage.isEmpty {
                Text(verbatim: errorMessage)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.blocked)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chatDisconnectedErrorText")
            }
        }
        .padding(.horizontal, compact ? 12 : 14)
        .padding(.vertical, compact ? 9 : 12)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .onChange(of: terminal.address) { _, _ in
            isReconnecting = false
            errorMessage = nil
        }
        .accessibilityIdentifier("chatDisconnectedBanner")
    }

    private func triggerReconnect() {
        guard !isReconnecting else { return }
        let targetAddress = terminal.address
        isReconnecting = true
        errorMessage = nil
        Task {
            defer {
                if terminal.address == targetAddress {
                    isReconnecting = false
                }
            }
            do {
                let result = try await session.reconnectDisconnected(targetAddress)
                guard terminal.address == targetAddress else { return }
                switch result {
                case .true(let resumed, _):
                    onReconnected(resumed)
                case .false(let reason):
                    errorMessage = VelaL10n.disconnectedReconnectError(reason: reason, locale: locale)
                }
            } catch {
                guard terminal.address == targetAddress else { return }
                errorMessage = error.localizedDescription
            }
        }
    }
}

/// Finished read-only session banner (`ChatStageView`).
struct ChatFinishedSessionBanner: View {
    let terminal: HerdrTerminal
    let session: BridgeSessionModel
    let onNewAgentHere: (NewAgentSpacePrefill) -> Void
    let onRemovedFinished: () -> Void
    let onError: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.circlepath")
                    .foregroundStyle(colors.inkSecondary)
                Text(VelaL10n.r("Finished Session (Read-Only)"))
                    .font(.subheadline.weight(.semibold))
                Spacer()
            }
            HStack(spacing: 10) {
                Button {
                    onNewAgentHere(
                        NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId)
                    )
                } label: {
                    Label(VelaL10n.r("New Agent Here"), systemImage: "plus")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)

                Button(role: .destructive) {
                    Task {
                        do {
                            try await session.removeTerminal(terminal.address)
                            onRemovedFinished()
                        } catch {
                            onError(error.localizedDescription)
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Remove"), systemImage: "trash")
                        .font(.footnote.weight(.semibold))
                }
                .buttonStyle(.glass)
            }
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }
}

/// Empty or unbound transcript card (`ChatStageView`).
struct ChatEmptyOrUnboundCard: View {
    let terminal: HerdrTerminal
    let engine: String?
    let isUnbound: Bool
    let onSwitchToTerminal: () -> Void
    let onOpenBindSheet: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                EngineIcon(engine: engine, size: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(isUnbound ? VelaL10n.r("Transcript Not Bound Yet") : VelaL10n.r("Ready for Your First Message"))
                        .font(.headline)
                    Text(
                        isUnbound
                            ? VelaL10n.r("Open the interactive terminal first, or bind an existing session transcript manually.")
                            : VelaL10n.r("Send a prompt below or open the interactive terminal for direct TUI control.")
                    )
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                }
            }
            if terminal.isLive {
                HStack(spacing: 10) {
                    Button(action: onSwitchToTerminal) {
                        Label(VelaL10n.r("Terminal (>_)"), systemImage: "terminal")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                    }
                    .buttonStyle(.glassProminent)
                    .tint(colors.prominentFill)
                    .accessibilityIdentifier("openLiveTerminalCTA")

                    Button(action: onOpenBindSheet) {
                        Label(VelaL10n.r("Bind Transcript"), systemImage: "link")
                            .font(.footnote.weight(.semibold))
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("bindTranscriptCTA")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }
}

/// Top-of-transcript load-earlier pagination pill (`ChatStageView`).
struct ChatLoadEarlierHeader: View {
    let isLoadingEarlier: Bool
    let hasUserScrolled: Bool
    let isPinnedToBottom: Bool
    let onManualLoad: () -> Void
    let onAutoLoad: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack {
            Spacer()
            Button(action: onManualLoad) {
                HStack(spacing: 6) {
                    if isLoadingEarlier {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.up.circle")
                            .font(.caption.weight(.semibold))
                    }
                    Text(
                        isLoadingEarlier
                            ? VelaL10n.r("Loading earlier…", locale: locale)
                            : VelaL10n.r("Load earlier messages", locale: locale)
                    )
                    .font(.caption.weight(.semibold))
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(isLoadingEarlier)
            .accessibilityIdentifier("loadEarlierButton")
            .onAppear {
                guard hasUserScrolled, !isPinnedToBottom, !isLoadingEarlier else { return }
                onAutoLoad()
            }
            Spacer()
        }
    }
}

/// Compact inline error banner with retry button (`ChatStageView`).
struct ChatInlineErrorBanner: View {
    let message: String
    let onRetry: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 8) {
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
            Spacer()
            Button(VelaL10n.r("Retry"), action: onRetry)
                .font(.caption.weight(.bold))
                .foregroundStyle(colors.ink)
        }
        .padding(10)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}
#endif
