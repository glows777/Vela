#if os(iOS)
import SwiftUI
import VelaProtocol

/// Debounced cross-machine transcript search controller (`herdr.searchTranscripts`)
/// shared between the detached Search tab (`QuickSwitcherView`) and `CrossMachineSearchSheetView`.
@MainActor
@Observable
public final class CrossMachineSearchController {
    public private(set) var hits: [HerdrTranscriptSearchHit] = []
    public private(set) var isSearching = false
    public private(set) var truncated = false
    public private(set) var searchError: String?
    public private(set) var lastCompletedQuery: String = ""

    private var searchTask: Task<Void, Never>?
    private var requestSeq: UInt64 = 0

    public init() {}

    public func updateQuery(_ rawQuery: String, session: BridgeSessionModel, includeFinished: Bool = true) {
        searchTask?.cancel()
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard session.connectionStatus.isConnected,
            HerdrTranscriptSearchHelpers.shouldSearch(trimmed)
        else {
            requestSeq &+= 1
            hits = []
            truncated = false
            isSearching = false
            searchError = nil
            lastCompletedQuery = ""
            return
        }

        requestSeq &+= 1
        let seq = requestSeq
        isSearching = true
        searchError = nil

        searchTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(180))
            } catch {
                return
            }
            guard !Task.isCancelled, let self, self.requestSeq == seq else { return }
            do {
                let res = try await session.searchTranscripts(
                    query: trimmed,
                    limit: 25,
                    includeFinished: includeFinished
                )
                guard !Task.isCancelled, self.requestSeq == seq else { return }
                self.hits = res.hits
                self.truncated = res.truncated
                self.lastCompletedQuery = trimmed
                self.isSearching = false
            } catch is CancellationError {
                return
            } catch {
                guard self.requestSeq == seq else { return }
                self.hits = []
                self.truncated = false
                self.searchError = error.localizedDescription
                self.isSearching = false
            }
        }
    }

    public func cancel() {
        searchTask?.cancel()
        searchTask = nil
        isSearching = false
    }
}

/// Renders a single cross-machine transcript search hit with highlighted matching terms.
struct TranscriptSearchHitRow: View {
    let hit: HerdrTranscriptSearchHit
    let query: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let host = hit.machine ?? VelaL10n.tr("This computer", locale: locale)
        let meta = [host, hit.workspace].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")

        HStack(alignment: .top, spacing: 11) {
            EngineIcon(engine: hit.engine, size: 19, monochrome: !hit.live)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(verbatim: hit.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    Text(hit.role == .user ? VelaL10n.r("You") : VelaL10n.r("Agent"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(colors.surfaceSubtle, in: Capsule())

                    Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: hit.updatedAt, locale: locale))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }

                highlightedSnippetText(colors: colors)
                    .font(.caption)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)

                if !meta.isEmpty {
                    HStack(spacing: 5) {
                        Text(verbatim: meta)
                            .font(.caption2)
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                        if !hit.live {
                            Text(VelaL10n.r("Finished"))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                }
            }
        }
        .padding(.vertical, 3)
        .accessibilityIdentifier("transcriptSearchHit_\(hit.terminal)")
    }

    private func highlightedSnippetText(colors: VelaMonoColors) -> Text {
        let spans = HerdrTranscriptSearchHelpers.splitHighlightSpans(text: hit.snippet, query: query)
        var attributed = AttributedString()
        for span in spans {
            var part = AttributedString(span.text)
            if span.isMatch {
                part.foregroundColor = colors.ink
                part.font = .caption.weight(.bold)
                part.backgroundColor = colors.liveSoft
            } else {
                part.foregroundColor = colors.inkSecondary
            }
            attributed.append(part)
        }
        return Text(attributed)
    }
}

/// Dedicated native iOS 26 Cross-Machine Transcript Search sheet jumping straight to matching terminal + turn.
public struct CrossMachineSearchSheetView: View {
    let session: BridgeSessionModel
    let onSelectHit: (_ terminal: String, _ query: String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""
    @State private var includeFinished = true
    @State private var controller = CrossMachineSearchController()

    public init(
        session: BridgeSessionModel,
        onSelectHit: @escaping (_ terminal: String, _ query: String) -> Void
    ) {
        self.session = session
        self.onSelectHit = onSelectHit
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                if let error = controller.searchError {
                    Text(verbatim: error)
                        .font(.caption)
                        .foregroundStyle(colors.blocked)
                }

                if controller.isSearching && controller.hits.isEmpty {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        Text(VelaL10n.r("Searching transcripts across hosts…"))
                            .font(.subheadline)
                            .foregroundStyle(colors.inkSecondary)
                    }
                } else if !HerdrTranscriptSearchHelpers.shouldSearch(query) {
                    ContentUnavailableView(
                        VelaL10n.r("Search Agent Transcripts"),
                        systemImage: "magnifyingglass",
                        description: Text(VelaL10n.r("Type 2 or more characters to search conversations across local and remote machines."))
                    )
                } else if controller.hits.isEmpty {
                    ContentUnavailableView(
                        VelaL10n.r("No Matching Transcripts"),
                        systemImage: "doc.text.magnifyingglass",
                        description: Text(VelaL10n.r("No transcript snippets matched \"\(query)\"."))
                    )
                } else {
                    Section(VelaL10n.r("In Agent Chats (\(controller.hits.count))")) {
                        ForEach(controller.hits) { hit in
                            Button {
                                let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
                                dismiss()
                                onSelectHit(hit.terminal, trimmed)
                            } label: {
                                TranscriptSearchHitRow(hit: hit, query: query)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: VelaL10n.r("Search across all machines"))
            .navigationTitle(VelaL10n.r("Transcript Search"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Done")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Toggle(VelaL10n.r("Finished"), isOn: $includeFinished)
                        .toggleStyle(.button)
                        .font(.caption.weight(.semibold))
                }
            }
            .onChange(of: query) { _, next in
                controller.updateQuery(next, session: session, includeFinished: includeFinished)
            }
            .onChange(of: includeFinished) { _, next in
                controller.updateQuery(query, session: session, includeFinished: next)
            }
            .onDisappear {
                controller.cancel()
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(36)
        .accessibilityIdentifier("crossMachineSearchSheet")
    }
}
#endif
