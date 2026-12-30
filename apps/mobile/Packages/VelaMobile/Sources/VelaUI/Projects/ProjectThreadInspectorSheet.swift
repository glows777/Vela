#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - Expanded Diff / Files / Terminal Inspector Sheet for Project Threads

public enum ProjectThreadInspectorTab: String, CaseIterable, Sendable, Identifiable {
    case workspace
    case terminal

    public var id: String { rawValue }
}

struct ProjectThreadInspectorSheet: View {
    @Bindable var session: BridgeSessionModel
    let terminal: HerdrTerminal
    let onNewAgentHere: (NewAgentSpacePrefill) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedTab: ProjectThreadInspectorTab

    init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        initialTab: ProjectThreadInspectorTab,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void
    ) {
        self.session = session
        self.terminal = terminal
        self.onNewAgentHere = onNewAgentHere
        _selectedTab = State(initialValue: initialTab)
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            Picker(VelaL10n.r("Inspector mode", locale: locale), selection: $selectedTab) {
                Text(VelaL10n.r("Diff & Files", locale: locale)).tag(ProjectThreadInspectorTab.workspace)
                Text(VelaL10n.r("Terminal", locale: locale)).tag(ProjectThreadInspectorTab.terminal)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 10)
            .background(colors.canvas)
            .accessibilityIdentifier("threadInspectorModePicker")

            Divider()

            switch selectedTab {
            case .workspace:
                WorkspaceInspectorSheetView(
                    session: session,
                    terminal: terminal,
                    onDirtyCountChanged: { _ in },
                    onMentionFile: nil
                )
            case .terminal:
                NavigationStack {
                    TerminalStageView(
                        session: session,
                        terminal: terminal,
                        showSpaceStrip: false
                    )
                    .navigationTitle(VelaL10n.r("Terminal", locale: locale))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button(VelaL10n.r("Done", locale: locale)) {
                                dismiss()
                            }
                        }
                    }
                }
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationCornerRadius(36)
    }
}
#endif
