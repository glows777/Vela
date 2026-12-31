import Foundation
import VelaProtocol

// MARK: - Cross-Platform Diff View Primitives & Adapters (Unit-Tested on macOS & iOS)

public enum VelaDiffLineTone: Sendable, Equatable {
    case add, remove, context, hunk, meta

    public var prefix: String {
        switch self {
        case .add: "+"
        case .remove: "-"
        case .context: " "
        case .hunk, .meta: ""
        }
    }
}

public struct VelaDiffLineEntry: Identifiable, Sendable, Equatable {
    public let id: String
    public let tone: VelaDiffLineTone
    public let text: String
    public let oldLine: Int?
    public let newLine: Int?

    public init(id: String, tone: VelaDiffLineTone, text: String, oldLine: Int? = nil, newLine: Int? = nil) {
        self.id = id
        self.tone = tone
        self.text = text
        self.oldLine = oldLine
        self.newLine = newLine
    }

    public static func from(_ row: WorkspaceParsedDiffRow) -> VelaDiffLineEntry {
        let tone: VelaDiffLineTone = switch row.kind {
        case .add: .add
        case .del: .remove
        case .ctx: .context
        case .hunk: .hunk
        case .meta: .meta
        }
        return VelaDiffLineEntry(id: row.id, tone: tone, text: row.text, oldLine: row.oldLine, newLine: row.newLine)
    }

    public static func from(_ line: TurnDiffPreviewLine, index: Int) -> VelaDiffLineEntry {
        let tone: VelaDiffLineTone = line.kind == .add ? .add : (line.kind == .remove ? .remove : .context)
        return VelaDiffLineEntry(id: "\(index)", tone: tone, text: line.text)
    }

    public static func from(_ row: HerdrLineDiffRow, index: Int) -> VelaDiffLineEntry {
        let tone: VelaDiffLineTone = row.op == .add ? .add : (row.op == .remove ? .remove : .context)
        return VelaDiffLineEntry(id: "rw_\(index)", tone: tone, text: row.text, oldLine: row.oldLine, newLine: row.newLine)
    }

    public static func from(_ segment: IntelligentUIDiffSegment, index: Int) -> VelaDiffLineEntry {
        switch segment {
        case .insert(let text): VelaDiffLineEntry(id: "iui_\(index)", tone: .add, text: text)
        case .delete(let text): VelaDiffLineEntry(id: "iui_\(index)", tone: .remove, text: text)
        case .equal(let text): VelaDiffLineEntry(id: "iui_\(index)", tone: .context, text: text)
        }
    }
}

public struct VelaDiffStatSummary: Sendable, Equatable {
    public let additions: Int?
    public let deletions: Int?
    public let binary: Bool
    public let useUnicodeMinus: Bool

    public init(additions: Int?, deletions: Int?, binary: Bool = false, useUnicodeMinus: Bool = false) {
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
        self.useUnicodeMinus = useUnicodeMinus
    }

    public var additionsText: String? {
        guard !binary, let additions, additions > 0 else { return nil }
        return "+\(additions)"
    }

    public var deletionsText: String? {
        guard !binary, let deletions, deletions > 0 else { return nil }
        return "\(useUnicodeMinus ? "−" : "-")\(deletions)"
    }
}

#if os(iOS)
import SwiftUI

struct VelaDiffStatBadge: View {
    let additions: Int?
    let deletions: Int?
    var binary: Bool = false
    var useUnicodeMinus: Bool = false
    var font: Font = .caption2.monospaced().weight(.semibold)
    var spacing: CGFloat = 4

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let summary = VelaDiffStatSummary(additions: additions, deletions: deletions, binary: binary, useUnicodeMinus: useUnicodeMinus)
        if summary.binary {
            Text(verbatim: "BIN").font(font).foregroundStyle(colors.inkTertiary)
        } else {
            HStack(spacing: spacing) {
                if let addText = summary.additionsText { Text(verbatim: addText).foregroundStyle(colors.live) }
                if let delText = summary.deletionsText { Text(verbatim: delText).foregroundStyle(colors.blocked) }
            }
            .font(font)
            .monospacedDigit()
        }
    }
}

enum VelaDiffLineStyle: Sendable, Equatable {
    case unifiedNumbered
    case compactHunk
    case wrappedPill(fontSize: CGFloat)
}

struct VelaDiffLineRow: View {
    let entry: VelaDiffLineEntry
    let style: VelaDiffLineStyle

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let bg: Color = switch entry.tone {
        case .add: colors.liveSoft
        case .remove: colors.blockedSoft
        case .hunk: colors.surfaceSubtle
        case .meta, .context: .clear
        }
        let compactFg: Color = entry.tone == .add ? colors.live : (entry.tone == .remove ? colors.blocked : colors.inkSecondary)

        switch style {
        case .unifiedNumbered:
            let fg: Color = entry.tone == .meta ? colors.inkTertiary : (entry.tone == .context ? colors.ink : compactFg)
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                if entry.tone == .meta || entry.tone == .hunk {
                    Text(entry.text.isEmpty ? " " : entry.text)
                        .font(.system(size: 11.5, weight: entry.tone == .hunk ? .semibold : .regular, design: .monospaced))
                        .foregroundStyle(fg)
                        .fixedSize(horizontal: true, vertical: false)
                } else {
                    Text(entry.oldLine.map(String.init) ?? "").font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(colors.inkTertiary).frame(width: 28, alignment: .trailing).padding(.trailing, 5)
                    Text(entry.newLine.map(String.init) ?? "").font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(colors.inkTertiary).frame(width: 28, alignment: .trailing).padding(.trailing, 8)
                    Text(entry.text.isEmpty ? " " : entry.text).font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(fg).fixedSize(horizontal: true, vertical: false)
                }
                Spacer(minLength: 16)
            }
            .padding(.horizontal, 12).padding(.vertical, 2.5)
            .frame(maxWidth: .infinity, alignment: .leading).background(bg)

        case .compactHunk:
            Text(verbatim: "\(entry.tone.prefix)\(entry.text)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(compactFg)
                .fixedSize(horizontal: true, vertical: false)

        case .wrappedPill(let fontSize):
            HStack(alignment: .top, spacing: 6) {
                Text(verbatim: entry.tone.prefix).font(.system(size: fontSize, weight: .bold, design: .monospaced)).foregroundStyle(compactFg)
                Text(verbatim: entry.text).font(.system(size: fontSize, design: .monospaced)).foregroundStyle(compactFg)
                    .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(bg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
    }
}

struct VelaExpandableFileDiffCard: View {
    let title: String
    let subtitle: String?
    let additions: Int
    let deletions: Int
    let isExpanded: Bool
    let hunkGroups: [[VelaDiffLineEntry]]
    let cornerRadius: CGFloat
    let fillCanvas: Bool
    let compactHeader: Bool
    let onToggle: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(alignment: .leading, spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: compactHeader ? 6 : 8) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: compactHeader ? 9 : 10, weight: .bold)).foregroundStyle(colors.inkTertiary)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: title)
                            .font(compactHeader ? .caption.monospaced().weight(.medium) : .footnote.monospaced().weight(.semibold))
                            .foregroundStyle(colors.ink).lineLimit(1).truncationMode(compactHeader ? .middle : .tail)
                        if let subtitle, !subtitle.isEmpty {
                            Text(verbatim: subtitle).font(.caption2.monospaced()).foregroundStyle(colors.inkTertiary)
                                .lineLimit(1).truncationMode(.head)
                        }
                    }
                    Spacer(minLength: compactHeader ? 4 : 6)
                    VelaDiffStatBadge(
                        additions: additions, deletions: deletions, useUnicodeMinus: true,
                        font: compactHeader ? .caption2.monospaced() : .caption2.monospaced().weight(.semibold),
                        spacing: compactHeader ? 4 : 5
                    )
                }
                .padding(.horizontal, compactHeader ? 10 : 12).padding(.vertical, compactHeader ? 8 : 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded && !hunkGroups.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(hunkGroups.enumerated()), id: \.offset) { _, lines in
                        ScrollView(.horizontal, showsIndicators: false) {
                            VStack(alignment: .leading, spacing: 1) {
                                ForEach(lines) { VelaDiffLineRow(entry: $0, style: .compactHunk) }
                            }
                            .padding(8)
                        }
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: compactHeader ? 0 : 8, style: .continuous))
                    }
                }
                .padding(compactHeader ? 0 : 10)
            }
        }
        .velaMonoCard(colors: colors, cornerRadius: cornerRadius, fill: fillCanvas ? colors.canvas : colors.surface)
    }
}
#endif
