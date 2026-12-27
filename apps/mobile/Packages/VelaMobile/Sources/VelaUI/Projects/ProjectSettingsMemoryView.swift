#if os(iOS)
import SwiftUI
import VelaProtocol

/// `Project Settings > Memory` section (`Project instructions` `instructions.md` editor +
/// `Auto memory` `Use account memory` toggle + `MEMORY.md` & topic `.md` files drill-in
/// + bottom quick-add memory note bar).
struct ProjectSettingsMemorySection: View {
    @Bindable var session: BridgeSessionModel
    let projectSlug: String
    @Binding var instructionsDraft: String
    @Binding var savedInstructions: String
    @Binding var useAccountMemory: Bool
    @Binding var feedbackMessage: String?
    @Binding var errorMessage: String?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var quickNoteDraft = ""
    @State private var isSaving = false

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var memoryFiles: [ProjectMemoryFileSummary] {
        projectsModel.memoryBySlug[projectSlug] ?? []
    }

    private var indexFile: ProjectMemoryFileSummary? {
        memoryFiles.first(where: { $0.kind == .index && $0.layer == .project })
    }

    private var topicFiles: [ProjectMemoryFileSummary] {
        memoryFiles.filter { $0.kind == .topic }
    }

    private var hasUnsavedInstructions: Bool {
        instructionsDraft != savedInstructions
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(VelaL10n.r("Project instructions", locale: locale))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    Text(verbatim: "instructions.md")
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }

                TextEditor(text: $instructionsDraft)
                    .font(.caption.monospaced())
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 120)
                    .padding(10)
                    .background(colors.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
                    .accessibilityIdentifier("projectSettingsInstructionsEditor")

                HStack {
                    Text(verbatim: "\(instructionsDraft.count) / \(ProjectsHelpers.instructionsMaxChars)")
                        .font(.caption2.monospaced())
                        .monospacedDigit()
                        .foregroundStyle(colors.inkTertiary)
                    Spacer()
                    if hasUnsavedInstructions {
                        Button(VelaL10n.r("Discard", locale: locale)) {
                            instructionsDraft = savedInstructions
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)

                        Button(VelaL10n.r("Save changes", locale: locale)) {
                            Task { await saveInstructions() }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(colors.prominentFill, in: Capsule())
                        .disabled(isSaving)
                        .accessibilityIdentifier("projectSettingsSaveInstructionsButton")
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 12) {
                Text(VelaL10n.r("Auto memory", locale: locale))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)

                Toggle(
                    isOn: Binding(
                        get: { useAccountMemory },
                        set: { next in
                            useAccountMemory = next
                            Task { await updateUseAccountMemory(next) }
                        }
                    )
                ) {
                    Text(VelaL10n.r("Use account memory", locale: locale))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(colors.ink)
                }
                .accessibilityIdentifier("projectSettingsUseAccountMemoryToggle")

                if let indexFile {
                    Text(VelaL10n.r("Read every thread", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    NavigationLink(value: indexFile) {
                        memoryFileRow(indexFile, colors: colors)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("projectSettingsMemoryIndexRow")
                    Divider()
                }

                Text(VelaL10n.r("Memory files", locale: locale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                if topicFiles.isEmpty {
                    Text(VelaL10n.r("No topic memory files yet. Add a note below to store shared project knowledge.", locale: locale))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                } else {
                    ForEach(topicFiles) { file in
                        NavigationLink(value: file) {
                            memoryFileRow(file, colors: colors)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("projectSettingsMemoryTopic_\(file.filename)")
                        Divider()
                    }
                }

                HStack(spacing: 8) {
                    TextField(VelaL10n.r("Add a project memory note…", locale: locale), text: $quickNoteDraft)
                        .font(.subheadline)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(colors.canvas, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                        .accessibilityIdentifier("projectSettingsQuickMemoryInput")

                    Button {
                        Task { await quickAddNote() }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(colors.onProminent)
                            .frame(width: 34, height: 34)
                            .background(colors.prominentFill, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(quickNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSaving)
                    .accessibilityLabel(VelaL10n.r("Add memory note", locale: locale))
                    .accessibilityIdentifier("projectSettingsQuickMemorySubmit")
                }
            }
        }
    }

    private func memoryFileRow(_ file: ProjectMemoryFileSummary, colors: VelaMonoColors) -> some View {
        HStack(spacing: 10) {
            Image(systemName: file.kind == .index ? "book.closed" : "doc.text")
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(verbatim: file.kind == .index ? file.filename : file.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if file.layer == .account {
                        Text(VelaL10n.r("account", locale: locale))
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(colors.canvas, in: Capsule())
                    }
                }
                if let count = file.entryCount {
                    Text(VelaL10n.r("\(count) entries", locale: locale))
                        .font(.caption2)
                        .foregroundStyle(colors.inkSecondary)
                } else if !file.description.isEmpty {
                    Text(verbatim: file.description)
                        .font(.caption2)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: file.updatedAt, locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.inkTertiary)
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
    }

    private func saveInstructions() async {
        let submitted = instructionsDraft
        isSaving = true
        errorMessage = nil
        feedbackMessage = nil
        defer { isSaving = false }
        do {
            try await projectsModel.saveInstructions(slug: projectSlug, content: submitted)
            let state = ProjectsHelpers.markInstructionsSubmitted(
                submitted: submitted,
                currentDraft: instructionsDraft
            )
            savedInstructions = state.saved
            feedbackMessage = VelaL10n.tr("Saved instructions.md.", locale: locale)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func updateUseAccountMemory(_ next: Bool) async {
        errorMessage = nil
        do {
            _ = try await projectsModel.updateProject(slug: projectSlug, patch: ProjectUpdatePatch(useAccountMemory: next))
            await projectsModel.refreshMemory(slug: projectSlug, includeAccount: next)
        } catch {
            useAccountMemory = !next
            errorMessage = error.localizedDescription
        }
    }

    private func quickAddNote() async {
        let trimmed = quickNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }
        do {
            _ = try await session.quickAddProjectMemory(slug: projectSlug, layer: .project, text: trimmed)
            quickNoteDraft = ""
            await projectsModel.refreshMemory(slug: projectSlug, includeAccount: useAccountMemory)
            feedbackMessage = VelaL10n.tr("Added project memory note.", locale: locale)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

/// Drill-in view to read `MEMORY.md` or topic `.md` memory files and delete project-layer topics.
struct ProjectMemoryFileDetailView: View {
    @Bindable var session: BridgeSessionModel
    let projectSlug: String
    let summary: ProjectMemoryFileSummary

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var detail: ProjectMemoryFileDetail?
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var confirmDelete = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if isLoading && detail == nil {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                } else if let errorMessage {
                    Text(verbatim: errorMessage)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(colors.blocked)
                } else if let detail {
                    if let entry = detail.entry {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: entry.name)
                                .font(.headline)
                                .foregroundStyle(colors.ink)
                            if !entry.description.isEmpty {
                                Text(verbatim: entry.description)
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                        }
                        Divider()
                        VelaMarkdownView(markdown: entry.content, textSize: session.chatTextSize)
                    } else {
                        VelaMarkdownView(markdown: detail.rawContent, textSize: session.chatTextSize)
                    }
                }
            }
            .padding(16)
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationTitle(summary.kind == .index ? summary.filename : summary.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if summary.kind == .topic && summary.layer == .project {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .destructive) {
                        confirmDelete = true
                    } label: {
                        Image(systemName: "trash")
                    }
                    .accessibilityLabel(VelaL10n.r("Delete memory file", locale: locale))
                    .accessibilityIdentifier("memoryDetailDeleteButton")
                }
            }
        }
        .confirmationDialog(
            VelaL10n.r("Delete Memory File?", locale: locale),
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button(VelaL10n.r("Delete", locale: locale), role: .destructive) {
                Task { await deleteFile() }
            }
            Button(VelaL10n.r("Cancel", locale: locale), role: .cancel) {}
        }
        .task {
            await loadDetail()
        }
    }

    private func loadDetail() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            detail = try await session.readProjectMemory(
                slug: projectSlug,
                layer: summary.layer,
                filename: summary.filename,
                touchReadAt: true
            )
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteFile() async {
        do {
            _ = try await session.deleteProjectMemory(
                slug: projectSlug,
                layer: summary.layer,
                filename: summary.filename
            )
            await session.projects.refreshMemory(
                slug: projectSlug,
                includeAccount: session.projects.project(for: projectSlug)?.useAccountMemory
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
