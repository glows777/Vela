#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native iOS 26 Vela Mono Artifact Card (zero `WKWebView`).
/// Mirrors Desktop's Style A standalone tactile card aesthetic: quiet left icon slab,
/// crisp title + language/streaming pill, tabular metrics, clear Desktop-preview note
/// for interactive/web artifacts, one-tap Copy action, and tap-to-inspect source sheet.
public struct ArtifactCardView: View {
    public let card: CanonicalArtifactCard
    public var terminalAddress: String?
    public var workspaceRoot: String?
    public var session: BridgeSessionModel?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var showInspector = false
    @State private var copied = false

    public init(
        card: CanonicalArtifactCard,
        terminalAddress: String? = nil,
        workspaceRoot: String? = nil,
        session: BridgeSessionModel? = nil
    ) {
        self.card = card
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.session = session
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        HStack(spacing: 0) {
            Button {
                showInspector = true
            } label: {
                HStack(spacing: 0) {
                    iconSlab(colors: colors)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(verbatim: card.title)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            if card.isStreaming {
                                VelaStatusMark(state: .working, size: 10)
                            }

                            Spacer(minLength: 4)

                            if let badge = languageBadge {
                                Text(verbatim: badge)
                                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(colors.surfaceSubtle, in: Capsule())
                            }
                        }

                        Text(verbatim: metadataSubtitle)
                            .font(.caption2.monospaced())
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if card.kind.prefersDesktopInteractivePreview {
                            HStack(spacing: 4) {
                                Image(systemName: "desktopcomputer")
                                    .font(.system(size: 10, weight: .medium))
                                Text(VelaL10n.r("Open on Desktop for interactive preview"))
                                    .font(.caption2)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            .foregroundStyle(colors.inkTertiary)
                            .padding(.top, 1)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("artifactCard_\(card.artifactId)")

            if let payload = card.copyablePayload {
                Divider()
                    .frame(height: 28)

                Button {
                    UIPasteboard.general.string = payload
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .milliseconds(1400))
                        await MainActor.run { copied = false }
                    }
                } label: {
                    VStack(spacing: 2) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 12, weight: .semibold))
                        Text(copied ? VelaL10n.r("Copied") : VelaL10n.r("Copy"))
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(copied ? colors.live : colors.inkSecondary)
                    .frame(minWidth: 48, maxHeight: .infinity)
                    .padding(.horizontal, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copyAccessibilityLabel)
                .accessibilityIdentifier("artifactCopy_\(card.artifactId)")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityElement(children: .contain)
        .sheet(isPresented: $showInspector) {
            ArtifactDetailSheetView(
                card: card,
                terminalAddress: terminalAddress,
                workspaceRoot: workspaceRoot,
                session: session
            )
        }
    }

    private func iconSlab(colors: VelaMonoColors) -> some View {
        ZStack {
            colors.surfaceSubtle
            Image(systemName: Self.symbolName(for: card.kind))
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(colors.inkSecondary)
                .accessibilityHidden(true)
        }
        .frame(width: 46)
        .frame(maxHeight: .infinity)
        .overlay(alignment: .trailing) {
            Rectangle()
                .fill(colors.hairline)
                .frame(width: 0.5)
        }
    }

    private var languageBadge: String? {
        let trimmed = card.language.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        switch lower {
        case "open-artifacts", "artifact": return nil
        case "mcp-app": return "MCP"
        default: return lower.uppercased()
        }
    }

    private var metadataSubtitle: String {
        let kindLabel = VelaL10n.artifactKindLabel(card.kind, locale: locale)
        if card.isStreaming {
            if card.lineCount > 0 {
                let stats = VelaL10n.artifactMetricsSummary(
                    lineCount: card.lineCount,
                    byteLength: card.byteLength,
                    locale: locale
                )
                return "\(kindLabel) · \(stats) · \(VelaL10n.tr("Streaming…", locale: locale))"
            }
            return "\(kindLabel) · \(VelaL10n.tr("Streaming…", locale: locale))"
        }
        if card.lineCount > 0 || card.byteLength > 0 {
            let stats = VelaL10n.artifactMetricsSummary(
                lineCount: card.lineCount,
                byteLength: card.byteLength,
                locale: locale
            )
            return "\(kindLabel) · \(stats)"
        }
        if let path = card.workspacePath, !path.isEmpty {
            return "\(kindLabel) · \(path)"
        }
        if let server = card.mcpServer, let tool = card.mcpTool {
            return "\(kindLabel) · \(server) / \(tool)"
        }
        if let tool = card.mcpTool, !tool.isEmpty {
            return "\(kindLabel) · \(tool)"
        }
        return "\(kindLabel) · \(VelaL10n.tr("Tap to inspect", locale: locale))"
    }

    private var copyAccessibilityLabel: LocalizedStringResource {
        if card.source != nil {
            return copied ? VelaL10n.r("Copied code block") : VelaL10n.r("Copy code block")
        }
        if card.referenceUrl != nil {
            return copied ? VelaL10n.r("Copied link") : VelaL10n.r("Copy link")
        }
        return copied ? VelaL10n.r("Copied path") : VelaL10n.r("Copy path")
    }

    static func symbolName(for kind: ArtifactCardKind) -> String {
        switch kind {
        case .html, .openArtifacts, .mcpApp:
            return "macwindow"
        case .svg:
            return "square.on.circle"
        case .jsx, .tsx, .code:
            return "chevron.left.forwardslash.chevron.right"
        case .mermaid:
            return "point.3.connected.trianglepath.dotted"
        case .markdown, .document, .pdf:
            return "doc.richtext"
        case .image:
            return "photo"
        case .spreadsheet:
            return "tablecells"
        case .presentation:
            return "rectangle.on.rectangle.angled"
        case .archive:
            return "doc.zipper"
        }
    }
}
#endif
