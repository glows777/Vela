#if os(iOS)
import SwiftUI
import Textual
import UIKit
import VelaProtocol

/// Native iOS 26 Markdown renderer powered by `Textual` (`StructuredText`) styled for
/// Vela Mono Light / OLED Dark with 4-tier `ChatTextSize`, math support, text selection,
/// copyable syntax code cards, and defense-in-depth `SafeMarkdownGuard` protection against
/// `Textual` `TextBuilder` stack overflow on large artifacts or dense inline runs.
public struct VelaMarkdownView: View {
    public let markdown: String
    public var textSize: ChatTextSize
    /// Optional tone tint for the body ink (defaults to the palette ink).
    public var foreground: Color?
    /// Optional body point size override (defaults to `textSize.pointSize`).
    public var pointSize: CGFloat?
    /// Stable per-block identifier used for extracted inline artifact/fallback cards.
    public var baseId: String
    public var terminalAddress: String?
    public var session: BridgeSessionModel?

    @Environment(\.colorScheme) private var colorScheme

    public init(
        markdown: String,
        textSize: ChatTextSize = .default,
        foreground: Color? = nil,
        pointSize: CGFloat? = nil,
        baseId: String = "md",
        terminalAddress: String? = nil,
        session: BridgeSessionModel? = nil
    ) {
        self.markdown = markdown
        self.textSize = textSize
        self.foreground = foreground
        self.pointSize = pointSize
        self.baseId = baseId
        self.terminalAddress = terminalAddress
        self.session = session
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let segments = SafeMarkdownGuard.prepare(markdown, baseId: baseId)

        if segments.count == 1, case .rich(let chunk, let enableMath) = segments[0] {
            structuredTextBlock(chunk, enableMath: enableMath, colors: colors)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                    switch segment {
                    case .rich(let chunk, let enableMath):
                        structuredTextBlock(chunk, enableMath: enableMath, colors: colors)
                    case .plainText(let text):
                        Text(verbatim: text)
                            .font(.system(size: pointSize ?? textSize.pointSize))
                            .foregroundStyle(foreground ?? colors.ink)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    case .artifactCard(let card):
                        ArtifactCardView(
                            card: card,
                            terminalAddress: terminalAddress,
                            session: session
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func structuredTextBlock(
        _ chunk: String,
        enableMath: Bool,
        colors: VelaMonoColors
    ) -> some View {
        StructuredText(
            markdown: chunk,
            syntaxExtensions: enableMath ? [.math] : []
        )
        .font(.system(size: pointSize ?? textSize.pointSize))
        .foregroundStyle(foreground ?? colors.ink)
        // Innermost `.environment(\.codeBlockStyle)` wins over `.structuredTextStyle(.gitHub)`.
        .textual.codeBlockStyle(VelaMonoCodeBlockStyle(colors: colors))
        .textual.structuredTextStyle(.gitHub)
        .textual.overflowMode(.scroll)
        .textual.textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            SafeMarkdownGuard.isAllowedExternalURL(url) ? .systemAction : .discarded
        })
    }
}

/// Mono code card with subtle language badge, horizontal scroll overflow, and one-tap Copy.
private struct VelaMonoCodeBlockStyle: StructuredText.CodeBlockStyle {
    let colors: VelaMonoColors

    func makeBody(configuration: Configuration) -> some View {
        VelaMonoCodeBlockView(configuration: configuration, colors: colors)
            .textual.blockSpacing(.init(top: 6, bottom: 10))
    }
}

private struct VelaMonoCodeBlockView: View {
    let configuration: StructuredText.CodeBlockStyleConfiguration
    let colors: VelaMonoColors
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(languageLabel)
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
                Button {
                    configuration.codeBlock.copyToPasteboard()
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .milliseconds(1400))
                        await MainActor.run { copied = false }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10, weight: .semibold))
                        Text(copied ? VelaL10n.r("Copied") : VelaL10n.r("Copy"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(copied ? colors.live : colors.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(colors.surface, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? VelaL10n.r("Copied code block") : VelaL10n.r("Copy code block"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(colors.surfaceSubtle)

            Divider()

            Overflow {
                configuration.label
                    .textual.lineSpacing(.fontScaled(0.24))
                    .textual.fontScale(0.86)
                    .fixedSize(horizontal: false, vertical: true)
                    .monospaced()
                    .padding(12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.surface)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private var languageLabel: String {
        let trimmed = configuration.languageHint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "code" : trimmed.lowercased()
    }
}
#endif
