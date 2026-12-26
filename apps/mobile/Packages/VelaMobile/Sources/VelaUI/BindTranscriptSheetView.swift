#if os(iOS)
import SwiftUI
import VelaProtocol

/// Manual `Bind transcript` sheet listing session candidates returned by `herdr.listTranscriptCandidates`
/// alongside a prominent `Open Terminal (>_)` escape hatch (`Terminal first`).
struct BindTranscriptSheetView: View {
    let candidates: [HerdrTranscriptCandidate]
    let isLoading: Bool
    let errorMessage: String?
    let onBind: (HerdrTranscriptCandidate) -> Void
    let onRefresh: () -> Void
    let onOpenTerminal: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Button {
                        dismiss()
                        onOpenTerminal()
                    } label: {
                        Label(VelaL10n.r("Open Terminal First (>_)"), systemImage: "terminal")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.glassProminent)
                    .tint(colors.prominentFill)
                    .accessibilityIdentifier("bindSheetOpenTerminal")

                    if let errorMessage, !errorMessage.isEmpty {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(colors.blocked)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }

                    if isLoading {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(VelaL10n.r("Searching transcript candidates…"))
                                .font(.subheadline)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 24)
                    } else if candidates.isEmpty {
                        ContentUnavailableView(
                            VelaL10n.r("No Transcripts Found"),
                            systemImage: "doc.text.magnifyingglass",
                            description: Text(VelaL10n.r("No matching local session transcripts were detected for this working folder yet."))
                        )
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(candidates.enumerated()), id: \.element.id) { idx, candidate in
                                Button {
                                    dismiss()
                                    onBind(candidate)
                                } label: {
                                    HStack(spacing: 11) {
                                        EngineIcon(engine: candidate.engine, size: 18)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(candidate.title?.isEmpty == false ? candidate.title! : candidate.sessionId)
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(colors.ink)
                                                .lineLimit(1)
                                            Text(HerdrPathHelpers.shortenedCwd(candidate.path))
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(colors.inkTertiary)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 8)
                                        if let updatedMs = candidate.updatedAtMs,
                                            updatedMs.isFinite,
                                            abs(updatedMs) < 9_007_199_254_740_991.0
                                        {
                                            Text(VelaL10n.formatRelativeTime(timestampMs: Int64(updatedMs)))
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(colors.inkTertiary)
                                        }
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 11)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("bindCandidate_\(idx)")

                                if idx < candidates.count - 1 {
                                    Divider().padding(.leading, 44)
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
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Bind Transcript"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onRefresh()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel(VelaL10n.r("Refresh candidates"))
                }
            }
        }
        .presentationCornerRadius(36)
        .accessibilityIdentifier("bindTranscriptSheet")
    }
}
#endif
