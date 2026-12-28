#if os(iOS)
import SwiftUI
import VelaProtocol

/// Collapsible Mono `Snoozed` shelf card rendered inside `AgentsTabView` ONLY when
/// at least one agent is snoozed. Uses calm muted styling (zero alarmist red badges),
/// `monospacedDigit()` live countdowns, and inline `Resume now` / `Cancel` controls.
struct SnoozedShelfCard: View {
    let entries: [HerdrSnoozeState]
    let session: BridgeSessionModel
    let onSelect: (String) -> Void
    let onResumeNow: (HerdrSnoozeState) -> Void
    let onCancel: (HerdrSnoozeState) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var expanded = true

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if !entries.isEmpty {
            VStack(spacing: 0) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        expanded.toggle()
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 12)
                        Image(systemName: "moon")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        Text(VelaL10n.r("Snoozed"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        Text(verbatim: "\(entries.count)")
                            .font(.caption2.monospaced().weight(.bold))
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(colors.surfaceSubtle, in: Capsule())
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("snoozedShelfToggle")

                if expanded {
                    Divider()
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        VStack(spacing: 0) {
                            ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                                snoozedRow(entry, now: context.date, colors: colors)
                                if idx < entries.count - 1 {
                                    Divider().padding(.leading, 44)
                                }
                            }
                        }
                    }
                }
            }
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .accessibilityIdentifier("snoozedShelfCard")
        }
    }

    private func snoozedRow(
        _ entry: HerdrSnoozeState,
        now: Date,
        colors: VelaMonoColors
    ) -> some View {
        let terminal = session.terminal(for: entry.terminal)
        let title = terminal.map { HerdrSidebarQueries.displayTitle(for: $0, in: session.snapshot) }
            ?? session.snapshot?.sessionTitles[entry.terminal]
            ?? entry.terminal
        let engine = terminal.map { HerdrSidebarQueries.engineTag(for: $0, in: session.snapshot) }
        let failedError = entry.lastError?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasFailure = failedError?.isEmpty == false
        let countdownText = VelaL10n.formatSnoozeResumesIn(
            resumeAtMs: entry.resumeAtMs,
            lastError: entry.lastError,
            now: now,
            locale: locale
        )

        return HStack(spacing: 10) {
            Button {
                onSelect(entry.terminal)
            } label: {
                HStack(spacing: 10) {
                    EngineIcon(engine: engine, size: 18, monochrome: true)
                        .opacity(0.8)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        Text(verbatim: countdownText)
                            .font(.caption.monospaced())
                            .monospacedDigit()
                            .foregroundStyle(hasFailure ? colors.ink : colors.inkSecondary)
                            .lineLimit(1)
                        if let failedError, !failedError.isEmpty {
                            Text(verbatim: failedError)
                                .font(.caption2)
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                onResumeNow(entry)
            } label: {
                Text(VelaL10n.r("Resume now"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("snoozedResumeNow_\(entry.terminal)")

            Button {
                onCancel(entry)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkTertiary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Cancel snooze"))
            .accessibilityIdentifier("snoozedCancel_\(entry.terminal)")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .contextMenu {
            Button {
                onResumeNow(entry)
            } label: {
                Label(VelaL10n.r("Resume now"), systemImage: "play.fill")
            }
            Button(role: .destructive) {
                onCancel(entry)
            } label: {
                Label(VelaL10n.r("Cancel snooze"), systemImage: "xmark.circle")
            }
        }
        .accessibilityIdentifier("snoozedRow_\(entry.terminal)")
    }
}

/// Compact calm `/goal` & `/loop` pill rendered under the detail header in `AgentDetailShellView`.
struct OngoingHeaderPill: View {
    let ongoing: HerdrOngoingState
    let onTap: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isGoal = ongoing.goal != nil

        TimelineView(.periodic(from: .now, by: 30)) { context in
            let label = pillLabel(now: context.date)
            HStack(spacing: 8) {
                Button(action: onTap) {
                    HStack(spacing: 6) {
                        Image(systemName: isGoal ? "target" : "repeat")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                        Text(verbatim: label)
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if ongoing.blocksAutoSleep {
                            Image(systemName: "shield.lefthalf.filled")
                                .font(.caption2)
                                .foregroundStyle(colors.inkTertiary)
                        }
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ongoingHeaderPill")
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(colors.canvas)
            .overlay(alignment: .bottom) {
                Rectangle().fill(colors.hairline).frame(height: 0.5)
            }
        }
    }

    private func pillLabel(now: Date) -> String {
        if let goal = ongoing.goal {
            if goal.status == .active {
                let elapsed = VelaL10n.formatOngoingElapsed(sinceMs: goal.sinceMs, now: now, locale: locale)
                return VelaL10n.tr("Goal · \(elapsed)", locale: locale)
            }
            let status = VelaL10n.ongoingGoalStatusLabel(goal.status, locale: locale)
            return VelaL10n.tr("Goal · \(status)", locale: locale)
        }
        if let loop = ongoing.loop {
            if let nextAtMs = loop.nextAtMs {
                let clock = VelaL10n.formatOngoingClock(epochMs: nextAtMs, locale: locale)
                return VelaL10n.tr("Loop · \(clock)", locale: locale)
            }
            if let every = loop.everySeconds {
                let interval = VelaL10n.formatOngoingInterval(everySeconds: every, locale: locale)
                return VelaL10n.tr("Loop · \(interval)", locale: locale)
            }
        }
        return VelaL10n.tr("Loop", locale: locale)
    }
}

/// Detail sheet inspecting active `/goal` / `/loop` metadata and auto-sleep protection.
struct OngoingDetailSheet: View {
    let ongoing: HerdrOngoingState

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                if let goal = ongoing.goal {
                    Section {
                        if !goal.objective.isEmpty {
                            Text(verbatim: goal.objective)
                                .font(.body)
                                .foregroundStyle(colors.ink)
                        }
                        LabeledContent(VelaL10n.r("Status")) {
                            Text(verbatim: VelaL10n.ongoingGoalStatusLabel(goal.status, locale: locale))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(colors.inkSecondary)
                        }
                        if let checks = goal.checks, checks > 0 {
                            LabeledContent(VelaL10n.r("Checks")) {
                                Text(verbatim: "\(checks)")
                                    .font(.subheadline.monospaced())
                                    .monospacedDigit()
                            }
                        }
                        if let budget = goal.tokenBudget, budget > 0 {
                            let used = goal.tokensUsed ?? 0
                            LabeledContent(VelaL10n.r("Token budget")) {
                                Text(verbatim: "\(used) / \(budget)")
                                    .font(.caption.monospaced())
                                    .monospacedDigit()
                            }
                        }
                        if let reason = goal.lastCheck?.reason, !reason.isEmpty {
                            Text(verbatim: reason)
                                .font(.caption)
                                .foregroundStyle(colors.inkSecondary)
                        }
                    } header: {
                        Label(VelaL10n.r("Goal"), systemImage: "target")
                    }
                }

                if let loop = ongoing.loop {
                    Section {
                        if !loop.prompt.isEmpty {
                            Text(verbatim: loop.prompt)
                                .font(.body)
                                .foregroundStyle(colors.ink)
                        }
                        if let nextAtMs = loop.nextAtMs {
                            LabeledContent(VelaL10n.r("Next run")) {
                                Text(verbatim: VelaL10n.formatOngoingClock(epochMs: nextAtMs, locale: locale))
                                    .font(.subheadline.monospaced())
                                    .monospacedDigit()
                            }
                        }
                        if let cron = loop.cron, !cron.isEmpty {
                            LabeledContent(VelaL10n.r("Cron")) {
                                Text(verbatim: cron)
                                    .font(.caption.monospaced())
                            }
                        } else if let every = loop.everySeconds {
                            LabeledContent(VelaL10n.r("Interval")) {
                                Text(verbatim: VelaL10n.formatOngoingInterval(everySeconds: every, locale: locale))
                                    .font(.subheadline)
                            }
                        }
                        if let runs = loop.runs, runs > 0 {
                            LabeledContent(VelaL10n.r("Runs")) {
                                Text(verbatim: "\(runs)")
                                    .font(.subheadline.monospaced())
                                    .monospacedDigit()
                            }
                        }
                    } header: {
                        Label(VelaL10n.r("Loop"), systemImage: "repeat")
                    }
                }

                if ongoing.blocksAutoSleep {
                    Section {
                        Label {
                            Text(VelaL10n.r("Auto-sleep is paused while this autonomous task is active."))
                                .font(.footnote)
                                .foregroundStyle(colors.inkSecondary)
                        } icon: {
                            Image(systemName: "shield.lefthalf.filled")
                                .foregroundStyle(colors.inkSecondary)
                        }
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Autonomous Task"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done")) {
                        dismiss()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
#endif
