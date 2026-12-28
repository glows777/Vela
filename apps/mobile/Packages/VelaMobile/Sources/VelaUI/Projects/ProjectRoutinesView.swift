#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// `Overview > Routines` tab listing Cron & Webhook routines with native enabled toggle,
/// schedule expression, last run summary (including `(no output)` quiet indicator), and `Run now`.
public struct ProjectOverviewRoutinesTab: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var showCreateSheet = false
    @State private var editingRoutine: ProjectRoutine?

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var hasRepos: Bool {
        !(projectsModel.project(for: projectSlug)?.repos.isEmpty ?? true)
    }

    private var listResult: ProjectRoutinesListResult? {
        projectsModel.routinesResult(for: projectSlug)
    }

    private var routines: [ProjectRoutine] {
        listResult?.routines ?? []
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(VelaL10n.tr("Routines", locale: locale).uppercased())
                        .font(.caption.weight(.bold))
                        .tracking(0.7)
                        .foregroundStyle(colors.inkTertiary)
                    Spacer()
                    Button {
                        showCreateSheet = true
                    } label: {
                        Label(VelaL10n.r("New Routine", locale: locale), systemImage: "plus")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(colors.surface, in: Capsule())
                            .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .disabled(!session.connectionStatus.isConnected)
                    .accessibilityIdentifier("routinesNewButton")
                }
                .padding(.horizontal, 4)

                if let error = projectsModel.routinesError {
                    HStack(spacing: 8) {
                        VelaStatusDot(state: .blocked, size: 7)
                        Text(verbatim: error)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.blocked)
                        Spacer()
                    }
                    .padding(10)
                    .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                if projectsModel.isLoadingRoutines && listResult == nil {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(VelaL10n.r("Loading routines…", locale: locale))
                            .font(.subheadline)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if routines.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(VelaL10n.r("No Routines Configured", locale: locale))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(VelaL10n.r("Schedule Cron checks or GitHub Webhook triggers for this project. Silent runs appear cleanly as (no output).", locale: locale))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
                } else {
                    VStack(spacing: 10) {
                        ForEach(routines) { routine in
                            routineCard(routine, colors: colors)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .refreshable {
            await projectsModel.refreshRoutines(slug: projectSlug)
        }
        .task(id: projectSlug) {
            await projectsModel.refreshRoutines(slug: projectSlug)
        }
        .sheet(isPresented: $showCreateSheet) {
            ProjectCreateRoutineSheet(
                session: session,
                projectSlug: projectSlug,
                hasRepos: hasRepos,
                editing: nil
            )
        }
        .sheet(item: $editingRoutine) { routine in
            ProjectCreateRoutineSheet(
                session: session,
                projectSlug: projectSlug,
                hasRepos: hasRepos,
                editing: routine
            )
        }
    }

    private func routineCard(_ routine: ProjectRoutine, colors: VelaMonoColors) -> some View {
        let isRunning = projectsModel.runningRoutineIds.contains(routine.id)
        let effectiveTarget: ProjectRoutineTarget = routine.target ?? (hasRepos ? .thread : .main)
        let triggerSymbol: String = switch routine.trigger {
        case .cron: "clock"
        case .webhook: "bolt.horizontal"
        }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: triggerSymbol)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                Text(verbatim: routine.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)

                Spacer(minLength: 6)

                Toggle(
                    "",
                    isOn: Binding(
                        get: { routine.enabled },
                        set: { next in
                            Task {
                                await projectsModel.toggleRoutineEnabled(
                                    slug: projectSlug,
                                    routine: routine,
                                    enabled: next
                                )
                            }
                        }
                    )
                )
                .labelsHidden()
                .accessibilityLabel(VelaL10n.r("Enable \(routine.name)", locale: locale))
                .accessibilityIdentifier("routineToggle_\(routine.id)")
            }

            HStack(spacing: 6) {
                Text(verbatim: ProjectsHelpers.formatRoutineSchedule(routine.trigger))
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                Text(verbatim: "·")
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkTertiary)
                Text(
                    effectiveTarget == .main
                        ? VelaL10n.r("Main", locale: locale)
                        : VelaL10n.r("Thread", locale: locale)
                )
                .font(.caption.monospaced())
                .foregroundStyle(colors.inkTertiary)
                .accessibilityIdentifier("routineTarget_\(routine.id)")
                if effectiveTarget == .thread && routine.notifyMain == true {
                    Text(verbatim: "·")
                        .font(.caption.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                    Text(VelaL10n.r("Notify Main", locale: locale))
                        .font(.caption.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .accessibilityIdentifier("routineNotifyMain_\(routine.id)")
                }
            }

            HStack(spacing: 8) {
                lastRunSummaryView(routine, colors: colors)
                Spacer(minLength: 6)
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    editingRoutine = routine
                } label: {
                    Image(systemName: "pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .frame(width: 28, height: 28)
                        .background(colors.surfaceSubtle, in: Circle())
                        .overlay(Circle().stroke(colors.hairline, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .disabled(!session.connectionStatus.isConnected)
                .accessibilityLabel(VelaL10n.r("Edit \(routine.name)", locale: locale))
                .accessibilityIdentifier("routineEdit_\(routine.id)")

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await projectsModel.runRoutineNow(slug: projectSlug, routineId: routine.id) }
                } label: {
                    HStack(spacing: 5) {
                        if isRunning {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "play.fill")
                                .font(.system(size: 9))
                        }
                        Text(VelaL10n.r("Run now", locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .disabled(isRunning || !session.connectionStatus.isConnected)
                .accessibilityIdentifier("routineRunNow_\(routine.id)")
            }
        }
        .padding(13)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .accessibilityIdentifier("routineCard_\(routine.id)")
    }

    @ViewBuilder
    private func lastRunSummaryView(_ routine: ProjectRoutine, colors: VelaMonoColors) -> some View {
        if let status = routine.lastRunStatus {
            let timeStr = routine.lastRunAt.map { VelaL10n.formatRelativeTime(timestampMs: $0, locale: locale) }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if status == .noOutput {
                        Text(VelaL10n.r("(no output)", locale: locale))
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                    } else if status == .error {
                        Text(VelaL10n.r("Error", locale: locale))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.blocked)
                    } else {
                        Text(VelaL10n.r("Completed", locale: locale))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.live)
                    }
                    if let timeStr {
                        Text(verbatim: "· \(timeStr)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                    }
                }
                if status != .noOutput,
                    let summary = routine.lastRunSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !summary.isEmpty
                {
                    Text(verbatim: summary)
                        .font(.caption2)
                        .foregroundStyle(status == .error ? colors.blocked : colors.inkSecondary)
                        .lineLimit(2)
                }
            }
        } else {
            Text(VelaL10n.r("Never run", locale: locale))
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)
        }
    }
}

private struct ProjectCreateRoutineSheet: View {
    private enum TriggerMode: String {
        case cron
        case webhook
    }

    @Bindable var session: BridgeSessionModel
    let projectSlug: String
    let hasRepos: Bool
    let editing: ProjectRoutine?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var prompt: String
    @State private var triggerMode: TriggerMode
    @State private var cronExpression: String
    @State private var webhookEvent: String
    @State private var routineTarget: ProjectRoutineTarget
    @State private var notifyMain: Bool
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(
        session: BridgeSessionModel,
        projectSlug: String,
        hasRepos: Bool,
        editing: ProjectRoutine?
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.hasRepos = hasRepos
        self.editing = editing
        _name = State(initialValue: editing?.name ?? "")
        _prompt = State(initialValue: editing?.prompt ?? "")
        if let trigger = editing?.trigger {
            switch trigger {
            case .cron(let expr, _):
                _triggerMode = State(initialValue: .cron)
                _cronExpression = State(initialValue: expr)
                _webhookEvent = State(initialValue: "pull_request.opened")
            case .webhook(let event, _, _):
                _triggerMode = State(initialValue: .webhook)
                _cronExpression = State(initialValue: "0 9 * * *")
                _webhookEvent = State(initialValue: event)
            }
        } else {
            _triggerMode = State(initialValue: .cron)
            _cronExpression = State(initialValue: "0 9 * * *")
            _webhookEvent = State(initialValue: "pull_request.opened")
        }
        let defaultTarget: ProjectRoutineTarget = hasRepos ? (editing?.target ?? .thread) : .main
        _routineTarget = State(initialValue: defaultTarget)
        _notifyMain = State(initialValue: editing?.notifyMain ?? false)
    }

    private var effectiveTarget: ProjectRoutineTarget {
        hasRepos ? routineTarget : .main
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Form {
                Section(VelaL10n.r("Routine", locale: locale)) {
                    TextField(VelaL10n.r("Routine name", locale: locale), text: $name)
                    TextField(VelaL10n.r("Prompt", locale: locale), text: $prompt, axis: .vertical)
                        .lineLimit(2...5)
                }

                Section(VelaL10n.r("Trigger", locale: locale)) {
                    Picker(VelaL10n.r("Trigger type", locale: locale), selection: $triggerMode) {
                        Text(VelaL10n.r("Cron", locale: locale)).tag(TriggerMode.cron)
                        Text(VelaL10n.r("Webhook", locale: locale)).tag(TriggerMode.webhook)
                    }
                    .pickerStyle(.segmented)

                    if triggerMode == .cron {
                        TextField(VelaL10n.r("Cron expression (e.g. 0 9 * * *)", locale: locale), text: $cronExpression)
                            .font(.callout.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        TextField(VelaL10n.r("Webhook event (e.g. pull_request.opened)", locale: locale), text: $webhookEvent)
                            .font(.callout.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }

                Section {
                    targetSegmentedControl(colors: colors)
                    if !hasRepos {
                        Text(VelaL10n.r("Thread requires at least one connected repository.", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkTertiary)
                            .accessibilityIdentifier("routineThreadRequiresRepoHint")
                    }
                    if effectiveTarget == .thread {
                        Toggle(isOn: $notifyMain) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(VelaL10n.r("Notify Main on output", locale: locale))
                                    .font(.callout)
                                Text(VelaL10n.r("Wake Main automatically when this routine produces non-empty output.", locale: locale))
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                        }
                        .accessibilityIdentifier("routineNotifyMainToggle")
                    }
                } header: {
                    Text(VelaL10n.r("Run in", locale: locale))
                }

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(
                editing == nil
                    ? VelaL10n.r("New Routine", locale: locale)
                    : VelaL10n.r("Edit Routine", locale: locale)
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel", locale: locale)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await save() }
                    } label: {
                        if isSaving {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(VelaL10n.r("Save", locale: locale))
                        }
                    }
                    .disabled(
                        isSaving
                            || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    )
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
    }

    private func targetSegmentedControl(colors: VelaMonoColors) -> some View {
        HStack(spacing: 3) {
            targetSegmentButton(
                target: .main,
                label: VelaL10n.r("Main", locale: locale),
                disabled: false,
                colors: colors
            )
            targetSegmentButton(
                target: .thread,
                label: VelaL10n.r("Thread", locale: locale),
                disabled: !hasRepos,
                colors: colors
            )
        }
        .padding(3)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func targetSegmentButton(
        target: ProjectRoutineTarget,
        label: LocalizedStringResource,
        disabled: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let selected = effectiveTarget == target
        return Button {
            guard !disabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            withAnimation(.easeInOut(duration: 0.16)) {
                routineTarget = target
            }
        } label: {
            Text(label)
                .font(.footnote.weight(selected ? .semibold : .medium))
                .foregroundStyle(selected ? colors.ink : colors.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: 30)
                .background(
                    selected ? colors.surface : Color.clear,
                    in: RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                        .stroke(selected ? colors.hairlineStrong : Color.clear, lineWidth: 0.75)
                )
                .opacity(disabled ? 0.45 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityIdentifier("routineTargetOption_\(target.rawValue)")
    }

    private func save() async {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty, !trimmedPrompt.isEmpty else { return }
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }

        let trigger: ProjectRoutineTrigger = switch triggerMode {
        case .cron:
            .cron(expression: cronExpression.trimmingCharacters(in: .whitespacesAndNewlines), timezone: nil)
        case .webhook:
            .webhook(event: webhookEvent.trimmingCharacters(in: .whitespacesAndNewlines), repo: nil, filter: nil)
        }

        do {
            _ = try await session.upsertProjectRoutine(
                slug: projectSlug,
                routine: ProjectRoutineUpsertInput(
                    id: editing?.id,
                    name: trimmedName,
                    prompt: trimmedPrompt,
                    enabled: editing?.enabled ?? true,
                    trigger: trigger,
                    engine: editing?.engine,
                    target: effectiveTarget,
                    notifyMain: effectiveTarget == .thread ? notifyMain : nil
                )
            )
            await session.projects.refreshRoutines(slug: projectSlug)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
