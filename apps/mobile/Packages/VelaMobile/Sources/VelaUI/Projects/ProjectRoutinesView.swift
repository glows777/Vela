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

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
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
            ProjectCreateRoutineSheet(session: session, projectSlug: projectSlug)
        }
    }

    private func routineCard(_ routine: ProjectRoutine, colors: VelaMonoColors) -> some View {
        let isRunning = projectsModel.runningRoutineIds.contains(routine.id)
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

            Text(verbatim: ProjectsHelpers.formatRoutineSchedule(routine.trigger))
                .font(.caption.monospaced())
                .foregroundStyle(colors.inkSecondary)

            HStack(spacing: 8) {
                lastRunSummaryView(routine, colors: colors)
                Spacer(minLength: 6)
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

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var prompt = ""
    @State private var triggerMode: TriggerMode = .cron
    @State private var cronExpression = "0 9 * * *"
    @State private var webhookEvent = "pull_request.opened"
    @State private var isSaving = false
    @State private var errorMessage: String?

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

                if let errorMessage {
                    Section {
                        Text(verbatim: errorMessage)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                    }
                }
            }
            .navigationTitle(VelaL10n.r("New Routine", locale: locale))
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
                    name: trimmedName,
                    prompt: trimmedPrompt,
                    enabled: true,
                    trigger: trigger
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
