#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - Visualization Primitives: `Diff`, `Steps`, and Controlled `<Svg>`

// MARK: 1. Diff (Word / Line with Diff | Original | Revised Picker)

struct VelaUiDiffView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @State private var localMode: String = "diff"

    private var beforeText: String { node.props["before"]?.stringValue ?? "" }
    private var afterText: String { node.props["after"]?.stringValue ?? "" }
    private var granularity: String { node.props["granularity"]?.stringValue?.lowercased() ?? "word" }
    private var controlledMode: String? { node.props["mode"]?.stringValue?.lowercased() }
    private var modeHandlerId: String? { node.props["onModeChange"]?.handlerId ?? node.props["onChange"]?.handlerId }

    private var activeMode: String {
        if modeHandlerId != nil, let controlledMode {
            return controlledMode
        }
        return localMode
    }

    var body: some View {
        let modeBinding = Binding<String>(
            get: { activeMode },
            set: { next in
                localMode = next
                if let handler = modeHandlerId {
                    onDispatch(handler, [.string(next)])
                }
            }
        )

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if let title = node.props["title"]?.stringValue, !title.isEmpty {
                    Text(title)
                        .font(.system(size: max(12, textSize.pointSize - 0.5), weight: .semibold))
                        .foregroundStyle(palette.colors.ink)
                }
                Spacer(minLength: 4)
                Picker(VelaL10n.r("Diff View"), selection: modeBinding) {
                    Text(VelaL10n.r("Diff")).tag("diff")
                    Text(VelaL10n.r("Original")).tag("original")
                    Text(VelaL10n.r("Revised")).tag("revised")
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 216)
            }

            Group {
                switch activeMode {
                case "original":
                    Text(beforeText)
                        .font(.system(size: max(12, textSize.pointSize - 0.5)))
                        .foregroundStyle(palette.colors.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                case "revised":
                    Text(afterText)
                        .font(.system(size: max(12, textSize.pointSize - 0.5)))
                        .foregroundStyle(palette.colors.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                default:
                    if granularity == "line" {
                        lineDiffView
                    } else {
                        wordDiffText
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear {
            if let controlledMode { localMode = controlledMode }
        }
        .onChange(of: controlledMode) { _, next in
            if let next { localMode = next }
        }
    }

    private var wordDiffText: some View {
        let segments = IntelligentUIDiffEngine.diffWords(before: beforeText, after: afterText)
        let composed: AttributedString = segments.reduce(into: AttributedString()) { acc, seg in
            switch seg {
            case .equal(let str):
                var part = AttributedString(str)
                part.foregroundColor = palette.colors.ink
                acc.append(part)
            case .delete(let str):
                var part = AttributedString(str)
                part.foregroundColor = palette.colors.blocked
                part.backgroundColor = palette.colors.blockedSoft
                part.strikethroughStyle = .single
                acc.append(part)
            case .insert(let str):
                var part = AttributedString(str)
                part.foregroundColor = palette.colors.live
                part.backgroundColor = palette.colors.liveSoft
                acc.append(part)
            }
        }
        return Text(composed)
            .font(.system(size: max(12, textSize.pointSize - 0.5)))
            .lineSpacing(4)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var lineDiffView: some View {
        let segments = IntelligentUIDiffEngine.diffLines(before: beforeText, after: afterText)
        return VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                let (prefix, text, fg, bg): (String, String, Color, Color) = switch seg {
                case .equal(let s): (" ", s, palette.colors.inkSecondary, Color.clear)
                case .delete(let s): ("-", s, palette.colors.blocked, palette.colors.blockedSoft)
                case .insert(let s): ("+", s, palette.colors.live, palette.colors.liveSoft)
                }
                HStack(alignment: .top, spacing: 6) {
                    Text(prefix)
                        .font(.system(size: max(11, textSize.pointSize - 2), weight: .bold, design: .monospaced))
                        .foregroundStyle(fg)
                    Text(text)
                        .font(.system(size: max(11, textSize.pointSize - 2), design: .monospaced))
                        .foregroundStyle(fg)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(bg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
        }
    }
}

// MARK: 2. Steps

private struct ParsedStepItem: Identifiable {
    let id: Int
    let title: String
    let description: String?
    let status: String?
}

struct VelaUiStepsView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.velaUiStreamingReveal) private var streamingReveal

    private var activeIndex: Int {
        node.props["activeIndex"]?.intValue ?? node.props["active"]?.intValue ?? 0
    }

    private var onSelectHandler: String? {
        node.props["onSelect"]?.handlerId ?? node.props["onChange"]?.handlerId
    }

    private var items: [ParsedStepItem] {
        guard let list = node.props["items"]?.arrayValue else { return [] }
        return list.enumerated().map { idx, item in
            if let str = item.stringValue {
                return ParsedStepItem(id: idx, title: str, description: nil, status: nil)
            }
            let obj = item.objectValue ?? [:]
            return ParsedStepItem(
                id: idx,
                title: obj["title"]?.stringValue ?? obj["label"]?.stringValue ?? VelaL10n.tr("Step \(idx + 1)"),
                description: obj["description"]?.stringValue ?? obj["desc"]?.stringValue,
                status: obj["status"]?.stringValue
            )
        }
    }

    var body: some View {
        let stepItems = items
        let colCount = sizeClass == .compact ? min(2, max(1, stepItems.count)) : min(4, max(1, stepItems.count))
        let gridCols = Array(repeating: GridItem(.flexible(), spacing: 8), count: colCount)

        LazyVGrid(columns: gridCols, spacing: 8) {
            ForEach(stepItems) { item in
                let isActive = item.status == "active" || item.id == activeIndex
                let isDone = item.status == "done"
                let isError = item.status == "error"

                Button {
                    if let handler = onSelectHandler {
                        onDispatch(handler, [.number(Double(item.id))])
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 5) {
                            let stepIndex = String(format: "%02d", item.id + 1)
                            Text(VelaL10n.r("STEP \(stepIndex)"))
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(
                                    isError
                                        ? palette.colors.blocked
                                        : (isDone ? palette.colors.live : palette.colors.inkTertiary)
                                )
                            Spacer(minLength: 2)
                            if isDone {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.colors.live)
                            } else if isError {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.colors.blocked)
                            }
                        }
                        Text(item.title)
                            .font(.system(size: max(12, textSize.pointSize - 1.5), weight: .semibold))
                            .foregroundStyle(palette.colors.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        if let desc = item.description, !desc.isEmpty {
                            Text(desc)
                                .font(.caption2)
                                .foregroundStyle(palette.colors.inkSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(
                        isActive ? palette.selectedFill : palette.colors.surface,
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(
                                isError
                                    ? palette.colors.blockedRing
                                    : (isActive ? palette.colors.ink : palette.colors.hairline),
                                lineWidth: isActive ? 1.2 : 0.75
                            )
                    )
                }
                .buttonStyle(.plain)
                .disabled(onSelectHandler == nil)
                .transition(VelaUiMotion.revealTransition(enabled: streamingReveal))
            }
        }
        .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: stepItems.map(\.id))
    }
}

// MARK: 3. Controlled `<Svg>` Conceptual Diagram Primitive (Semantic Colors Only)

struct VelaUiSvgView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let onDispatch: VelaUiDispatch

    @State private var containerWidth: CGFloat = 0

    private var viewBox: CGRect {
        let raw = node.props["viewBox"]?.stringValue ?? "0 0 320 120"
        let parts = raw
            .replacingOccurrences(of: ",", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .compactMap { Double($0) }
        if parts.count == 4, parts.allSatisfy(\.isFinite), parts[2] > 0, parts[3] > 0 {
            return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
        }
        let rawW = node.props["width"]?.doubleValue ?? 320
        let rawH = node.props["height"]?.doubleValue ?? 120
        let w = rawW.isFinite && rawW > 0 ? rawW : 320
        let h = rawH.isFinite && rawH > 0 ? rawH : 120
        return CGRect(x: 0, y: 0, width: max(1, w), height: max(1, h))
    }

    private var hasInteractiveChildren: Bool {
        Self.containsClickHandler(node)
    }

    private static func containsClickHandler(_ current: VelaUiNode) -> Bool {
        if current.props["onClick"]?.handlerId != nil { return true }
        return current.childNodes.contains { containsClickHandler($0) }
    }

    var body: some View {
        let box = viewBox
        let explicitHeight = node.props["height"]?.doubleValue
        let effectiveWidth = containerWidth > 0 ? Double(containerWidth) : 360.0
        let layout = VelaUiSvgLayout.compute(
            viewBoxMinX: Double(box.minX),
            viewBoxMinY: Double(box.minY),
            viewBoxWidth: Double(box.width),
            viewBoxHeight: Double(box.height),
            availableWidth: effectiveWidth,
            explicitHeight: explicitHeight
        )

        Group {
            if layout.needsHorizontalScroll {
                ScrollView(.horizontal, showsIndicators: true) {
                    svgCanvas(layout: layout)
                }
                .frame(height: CGFloat(layout.canvasHeight))
            } else {
                svgCanvas(layout: layout)
                    .frame(
                        minWidth: 0,
                        maxWidth: .infinity,
                        minHeight: CGFloat(layout.canvasHeight),
                        maxHeight: CGFloat(layout.canvasHeight),
                        alignment: .center
                    )
                    .clipped()
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { newWidth in
            if newWidth.isFinite, newWidth > 0, abs(newWidth - containerWidth) > 0.5 {
                containerWidth = newWidth
            }
        }
        .accessibilityElement(children: hasInteractiveChildren ? .contain : .ignore)
        .accessibilityLabel(node.props["label"]?.stringValue ?? VelaL10n.tr("Diagram"))
    }

    private func svgCanvas(layout: VelaUiSvgLayout) -> some View {
        let scale = CGFloat(layout.scale)
        let originX = CGFloat(layout.originX)
        let originY = CGFloat(layout.originY)
        let canvasWidth = CGFloat(layout.canvasWidth)
        let canvasHeight = CGFloat(layout.canvasHeight)

        return ZStack(alignment: .topLeading) {
            ForEach(node.childNodes) { child in
                svgElementView(
                    child,
                    scale: scale,
                    originX: originX,
                    originY: originY,
                    canvasWidth: canvasWidth
                )
            }
        }
        .frame(width: canvasWidth, height: canvasHeight, alignment: .topLeading)
        .clipped()
    }

    private static let maxSvgPathLength = 8192
    private static let maxStrokeWidth: Double = 32.0

    private func clampedStrokeWidth(_ raw: Double?, defaultValue: Double, scale: CGFloat) -> CGFloat {
        let clamped = min(Self.maxStrokeWidth, max(0.0, raw ?? defaultValue))
        return CGFloat(clamped) * max(0.5, scale)
    }

    private func svgElementView(
        _ element: VelaUiNode,
        scale: CGFloat,
        originX: CGFloat,
        originY: CGFloat,
        canvasWidth: CGFloat,
        inheritedClickHandler: String? = nil
    ) -> AnyView {
        let opacity = min(1.0, max(0.0, element.props["opacity"]?.doubleValue ?? 1.0))
        let ownClickHandler = element.props["onClick"]?.handlerId
        let effectiveClickHandler = ownClickHandler ?? inheritedClickHandler
        let translate = VelaUiSvgLayout.parseTranslateOffset(element.props["transform"]?.stringValue)
        let localOriginX = originX + CGFloat(translate.dx) * scale
        let localOriginY = originY + CGFloat(translate.dy) * scale

        let content: AnyView
        switch element.nodeType {
        case .g:
            content = AnyView(
                ZStack(alignment: .topLeading) {
                    ForEach(element.childNodes) { sub in
                        svgElementView(
                            sub,
                            scale: scale,
                            originX: localOriginX,
                            originY: localOriginY,
                            canvasWidth: canvasWidth,
                            inheritedClickHandler: effectiveClickHandler
                        )
                    }
                }
            )

        case .rect:
            let x = CGFloat(element.props["x"]?.doubleValue ?? 0) * scale + localOriginX
            let y = CGFloat(element.props["y"]?.doubleValue ?? 0) * scale + localOriginY
            let w = max(0, CGFloat(element.props["width"]?.doubleValue ?? 0) * scale)
            let h = max(0, CGFloat(element.props["height"]?.doubleValue ?? 0) * scale)
            let rx = CGFloat(element.props["rx"]?.doubleValue ?? 0) * scale
            let fillColor = palette.svgColor(element.props["fill"]?.stringValue)
            let strokeColor = palette.svgColor(element.props["stroke"]?.stringValue)
            let strokeWidth = clampedStrokeWidth(element.props["strokeWidth"]?.doubleValue, defaultValue: 1, scale: scale)
            let shape = RoundedRectangle(cornerRadius: rx, style: .continuous)

            let baseRect = ZStack {
                if let fillColor, fillColor != .clear { shape.fill(fillColor) }
                if let strokeColor, strokeColor != .clear { shape.stroke(strokeColor, lineWidth: strokeWidth) }
            }
            .frame(width: w, height: h)

            if let handler = effectiveClickHandler {
                content = AnyView(
                    baseRect
                        .contentShape(shape)
                        .onTapGesture { onDispatch(handler, []) }
                        .position(x: x + w * 0.5, y: y + h * 0.5)
                )
            } else {
                content = AnyView(
                    baseRect
                        .allowsHitTesting(false)
                        .position(x: x + w * 0.5, y: y + h * 0.5)
                )
            }

        case .circle:
            let cx = CGFloat(element.props["cx"]?.doubleValue ?? 0) * scale + localOriginX
            let cy = CGFloat(element.props["cy"]?.doubleValue ?? 0) * scale + localOriginY
            let r = max(0, CGFloat(element.props["r"]?.doubleValue ?? 0) * scale)
            let fillColor = palette.svgColor(element.props["fill"]?.stringValue)
            let strokeColor = palette.svgColor(element.props["stroke"]?.stringValue)
            let strokeWidth = clampedStrokeWidth(element.props["strokeWidth"]?.doubleValue, defaultValue: 1, scale: scale)

            let baseCircle = ZStack {
                if let fillColor, fillColor != .clear { Circle().fill(fillColor) }
                if let strokeColor, strokeColor != .clear { Circle().stroke(strokeColor, lineWidth: strokeWidth) }
            }
            .frame(width: r * 2, height: r * 2)

            if let handler = effectiveClickHandler {
                content = AnyView(
                    baseCircle
                        .contentShape(Circle())
                        .onTapGesture { onDispatch(handler, []) }
                        .position(x: cx, y: cy)
                )
            } else {
                content = AnyView(
                    baseCircle
                        .allowsHitTesting(false)
                        .position(x: cx, y: cy)
                )
            }

        case .line:
            let x1 = CGFloat(element.props["x1"]?.doubleValue ?? 0) * scale + localOriginX
            let y1 = CGFloat(element.props["y1"]?.doubleValue ?? 0) * scale + localOriginY
            let x2 = CGFloat(element.props["x2"]?.doubleValue ?? 0) * scale + localOriginX
            let y2 = CGFloat(element.props["y2"]?.doubleValue ?? 0) * scale + localOriginY
            let strokeColor = palette.svgColor(element.props["stroke"]?.stringValue) ?? palette.colors.hairlineStrong
            let strokeWidth = clampedStrokeWidth(element.props["strokeWidth"]?.doubleValue, defaultValue: 1, scale: scale)
            let dash = parseDashArray(element.props["strokeDasharray"]?.stringValue, scale: scale)

            let linePath = Path { path in
                path.move(to: CGPoint(x: x1, y: y1))
                path.addLine(to: CGPoint(x: x2, y: y2))
            }
            content = AnyView(
                linePath
                    .stroke(strokeColor, style: StrokeStyle(lineWidth: strokeWidth, dash: dash))
                    .allowsHitTesting(false)
            )

        case .path:
            let d = element.props["d"]?.stringValue ?? ""
            guard d.count <= Self.maxSvgPathLength else {
                content = AnyView(EmptyView())
                break
            }
            let rawPath = SVGPathBuilder.build(pathData: d)
            let transform = CGAffineTransform(translationX: localOriginX, y: localOriginY).scaledBy(x: scale, y: scale)
            let transformed = rawPath.applying(transform)
            let fillColor = palette.svgColor(element.props["fill"]?.stringValue)
            let strokeColor = palette.svgColor(element.props["stroke"]?.stringValue)
            let strokeWidth = clampedStrokeWidth(element.props["strokeWidth"]?.doubleValue, defaultValue: 1.5, scale: scale)
            let dash = parseDashArray(element.props["strokeDasharray"]?.stringValue, scale: scale)

            let basePath = ZStack {
                if let fillColor, fillColor != .clear { transformed.fill(fillColor) }
                if let strokeColor, strokeColor != .clear {
                    transformed.stroke(
                        strokeColor,
                        style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round, dash: dash)
                    )
                }
            }
            if let handler = effectiveClickHandler {
                content = AnyView(
                    basePath
                        .contentShape(transformed)
                        .onTapGesture { onDispatch(handler, []) }
                )
            } else {
                content = AnyView(basePath.allowsHitTesting(false))
            }

        case .svgText:
            let x = CGFloat(element.props["x"]?.doubleValue ?? 0) * scale + localOriginX
            let y = CGFloat(element.props["y"]?.doubleValue ?? 0) * scale + localOriginY
            let rawFontSize = element.props["fontSize"]?.doubleValue ?? 11.0
            let scaledFont = CGFloat(VelaUiSvgLayout.proportionalFontSize(raw: rawFontSize, scale: Double(scale)))
            let weight: Font.Weight = (element.props["fontWeight"]?.stringValue == "600"
                || element.props["fontWeight"]?.stringValue == "700"
                || element.props["fontWeight"]?.stringValue == "bold"
                || element.props["fontWeight"]?.stringValue == "semibold") ? .semibold : .regular
            let isMono = element.props["mono"]?.boolValue ?? false
            let fillColor = palette.svgColor(element.props["fill"]?.stringValue) ?? palette.colors.ink
            let text = element.textContent.isEmpty ? (element.props["text"]?.stringValue ?? "") : element.textContent
            let anchor = element.props["textAnchor"]?.stringValue ?? "start"
            let alignment: Alignment = switch anchor {
            case "middle": .center
            case "end": .trailing
            default: .leading
            }
            let baseline = element.props["dominantBaseline"]?.stringValue?.lowercased() ?? "auto"
            let positionedY: CGFloat = switch baseline {
            case "middle", "central": y
            case "hanging", "text-before-edge": y + scaledFont * 0.45
            default: y - scaledFont * 0.25
            }
            let labelFrameWidth = max(240, canvasWidth)
            let positionedX: CGFloat = switch anchor {
            case "middle": x
            case "end": x - labelFrameWidth * 0.5
            default: x + labelFrameWidth * 0.5
            }

            let baseText = Text(text)
                .font(
                    isMono
                        ? .system(size: scaledFont, weight: weight, design: .monospaced)
                        : .system(size: scaledFont, weight: weight)
                )
                .foregroundStyle(fillColor)
                .lineLimit(1)
                .fixedSize()

            if let handler = ownClickHandler {
                content = AnyView(
                    baseText
                        .contentShape(Rectangle())
                        .onTapGesture { onDispatch(handler, []) }
                        .frame(width: labelFrameWidth, alignment: alignment)
                        .position(x: positionedX, y: positionedY)
                )
            } else {
                content = AnyView(
                    baseText
                        .frame(width: labelFrameWidth, alignment: alignment)
                        .allowsHitTesting(false)
                        .position(x: positionedX, y: positionedY)
                )
            }

        default:
            content = AnyView(EmptyView())
        }

        return AnyView(content.opacity(opacity))
    }

    private func parseDashArray(_ raw: String?, scale: CGFloat) -> [CGFloat] {
        guard let raw, !raw.isEmpty else { return [] }
        return raw
            .replacingOccurrences(of: ",", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .compactMap { Double($0) }
            .filter { $0 > 0 }
            .map { CGFloat($0) * max(0.5, scale) }
    }
}
#endif

import Foundation

/// Pure cross-platform geometry calculator for `<Svg>` conceptual diagrams.
/// Preserves strict proportional scaling between shapes and `<SvgText>` labels, and
/// switches wide desktop diagrams (`fitWidthScale < minReadableScale`) to a smoothly
/// scrollable horizontal canvas on narrow phones so labels remain readable and stay inside boxes.
struct VelaUiSvgLayout: Sendable, Equatable {
    static let minReadableScale: Double = 0.78
    static let maxScrollCanvasWidth: Double = 960
    static let minHeight: Double = 48
    static let maxHeight: Double = 460
    static let minFontSize: Double = 4.0
    static let maxFontSize: Double = 36.0

    let scale: Double
    let canvasWidth: Double
    let canvasHeight: Double
    let originX: Double
    let originY: Double
    let needsHorizontalScroll: Bool

    private static let translateRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"translate\(\s*([-+]?(?:\d+\.?\d*|\.\d+))(?:\s*[,\s]\s*([-+]?(?:\d+\.?\d*|\.\d+)))?\s*\)"#
    )

    static func compute(
        viewBoxMinX: Double,
        viewBoxMinY: Double,
        viewBoxWidth: Double,
        viewBoxHeight: Double,
        availableWidth: Double,
        explicitHeight: Double? = nil
    ) -> VelaUiSvgLayout {
        let safeMinX = viewBoxMinX.isFinite ? viewBoxMinX : 0.0
        let safeMinY = viewBoxMinY.isFinite ? viewBoxMinY : 0.0
        let safeBoxW = viewBoxWidth.isFinite && viewBoxWidth > 0 ? viewBoxWidth : 320.0
        let safeBoxH = viewBoxHeight.isFinite && viewBoxHeight > 0 ? viewBoxHeight : 120.0
        let safeAvailW = availableWidth.isFinite && availableWidth > 0 ? availableWidth : 360.0
        let clampedExplicitHeight: Double? = {
            guard let explicitHeight, explicitHeight.isFinite, explicitHeight > 0 else { return nil }
            return min(maxHeight, max(minHeight, explicitHeight))
        }()
        let fitWidthScale = safeAvailW / safeBoxW

        if fitWidthScale < minReadableScale {
            let maxCanvasW = max(safeAvailW, maxScrollCanvasWidth)
            let scaleByMaxW = maxCanvasW / safeBoxW
            let initialScale = max(fitWidthScale, min(minReadableScale, scaleByMaxW))
            let naturalHeight = min(maxHeight, max(minHeight, safeBoxH * initialScale))
            let targetHeight = clampedExplicitHeight ?? naturalHeight
            let finalScale = min(initialScale, targetHeight / safeBoxH)
            let finalCanvasWidth = max(safeAvailW, safeBoxW * finalScale)
            let originX = (finalCanvasWidth - safeBoxW * finalScale) * 0.5 - safeMinX * finalScale
            let originY = (targetHeight - safeBoxH * finalScale) * 0.5 - safeMinY * finalScale
            return VelaUiSvgLayout(
                scale: finalScale,
                canvasWidth: finalCanvasWidth,
                canvasHeight: targetHeight,
                originX: originX,
                originY: originY,
                needsHorizontalScroll: finalCanvasWidth > safeAvailW + 1.0
            )
        }

        let naturalHeight = min(maxHeight, max(minHeight, safeBoxH * fitWidthScale))
        let targetHeight = clampedExplicitHeight ?? naturalHeight
        let scale = min(fitWidthScale, targetHeight / safeBoxH)
        let originX = (safeAvailW - safeBoxW * scale) * 0.5 - safeMinX * scale
        let originY = (targetHeight - safeBoxH * scale) * 0.5 - safeMinY * scale
        return VelaUiSvgLayout(
            scale: scale,
            canvasWidth: safeAvailW,
            canvasHeight: targetHeight,
            originX: originX,
            originY: originY,
            needsHorizontalScroll: false
        )
    }

    static func proportionalFontSize(raw: Double, scale: Double) -> Double {
        let safeRaw = raw.isFinite && raw > 0 ? raw : 11.0
        let safeScale = scale.isFinite && scale > 0 ? scale : 1.0
        return max(minFontSize, min(maxFontSize, safeRaw * safeScale))
    }

    static func parseTranslateOffset(_ transform: String?) -> (dx: Double, dy: Double) {
        guard let raw = transform?.trimmingCharacters(in: .whitespacesAndNewlines),
            !raw.isEmpty,
            raw.count <= 256,
            let regex = translateRegex
        else { return (0, 0) }
        let ns = raw as NSString
        var totalX = 0.0
        var totalY = 0.0
        for match in regex.matches(in: raw, range: NSRange(location: 0, length: ns.length)) {
            if match.range(at: 1).location != NSNotFound,
                let x = Double(ns.substring(with: match.range(at: 1))), x.isFinite
            {
                totalX += x
            }
            if match.range(at: 2).location != NSNotFound,
                let y = Double(ns.substring(with: match.range(at: 2))), y.isFinite
            {
                totalY += y
            }
        }
        return (totalX, totalY)
    }
}
