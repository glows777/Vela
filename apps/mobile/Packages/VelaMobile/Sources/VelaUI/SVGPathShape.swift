#if os(iOS)
import SwiftUI

/// Renders an SVG path `d` string scaled from its `viewBox` into any SwiftUI rect.
/// Supports SVG 1.1 commands `M/m`, `L/l`, `H/h`, `V/v`, `C/c`, `S/s`, `Q/q`, `T/t`, `A/a`, and `Z/z`.
public struct SVGPathShape: Shape, Sendable {
    public let pathData: String
    public let viewBox: CGRect

    public init(pathData: String, viewBox: CGRect) {
        self.pathData = pathData
        self.viewBox = viewBox
    }

    public func path(in rect: CGRect) -> Path {
        guard viewBox.width > 0, viewBox.height > 0, rect.width > 0, rect.height > 0 else {
            return Path()
        }
        let raw = SVGPathBuilder.build(pathData: pathData)
        let scale = min(rect.width / viewBox.width, rect.height / viewBox.height)
        let renderedWidth = viewBox.width * scale
        let renderedHeight = viewBox.height * scale
        let offsetX = rect.minX + (rect.width - renderedWidth) * 0.5 - viewBox.minX * scale
        let offsetY = rect.minY + (rect.height - renderedHeight) * 0.5 - viewBox.minY * scale
        let transform = CGAffineTransform(translationX: offsetX, y: offsetY).scaledBy(x: scale, y: scale)
        return raw.applying(transform)
    }
}

enum SVGPathBuilder {
    private static let maxCommands = 4_096

    static func build(pathData: String) -> Path {
        var scanner = Scanner(pathData)
        var path = Path()
        var current = CGPoint.zero
        var subpathStart = CGPoint.zero
        var lastCubicControl: CGPoint?
        var lastQuadControl: CGPoint?
        var command: Character?
        var commandCount = 0

        parseLoop: while commandCount < Self.maxCommands {
            scanner.skipSeparators()
            if scanner.isAtEnd { break parseLoop }
            let loopStart = scanner.position
            commandCount += 1

            if let nextCommand = scanner.readCommand() {
                command = nextCommand
            }
            guard let activeCommand = command else { break parseLoop }

            switch activeCommand {
            case "M", "m":
                guard let x = scanner.readNumber(), let y = scanner.readNumber() else { break parseLoop }
                let point = activeCommand == "m" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.move(to: point)
                current = point
                subpathStart = point
                lastCubicControl = nil
                lastQuadControl = nil
                // Subsequent coordinate pairs after M/m are implicit L/l commands per SVG spec.
                command = activeCommand == "m" ? "l" : "L"

            case "L", "l":
                guard let x = scanner.readNumber(), let y = scanner.readNumber() else { break parseLoop }
                let point = activeCommand == "l" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addLine(to: point)
                current = point
                lastCubicControl = nil
                lastQuadControl = nil

            case "H", "h":
                guard let x = scanner.readNumber() else { break parseLoop }
                let targetX = activeCommand == "h" ? current.x + x : x
                let point = CGPoint(x: targetX, y: current.y)
                path.addLine(to: point)
                current = point
                lastCubicControl = nil
                lastQuadControl = nil

            case "V", "v":
                guard let y = scanner.readNumber() else { break parseLoop }
                let targetY = activeCommand == "v" ? current.y + y : y
                let point = CGPoint(x: current.x, y: targetY)
                path.addLine(to: point)
                current = point
                lastCubicControl = nil
                lastQuadControl = nil

            case "C", "c":
                guard let x1 = scanner.readNumber(), let y1 = scanner.readNumber(),
                    let x2 = scanner.readNumber(), let y2 = scanner.readNumber(),
                    let x = scanner.readNumber(), let y = scanner.readNumber()
                else { break parseLoop }
                let isRel = activeCommand == "c"
                let c1 = isRel ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
                let c2 = isRel ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
                let end = isRel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addCurve(to: end, control1: c1, control2: c2)
                current = end
                lastCubicControl = c2
                lastQuadControl = nil

            case "S", "s":
                guard let x2 = scanner.readNumber(), let y2 = scanner.readNumber(),
                    let x = scanner.readNumber(), let y = scanner.readNumber()
                else { break parseLoop }
                let isRel = activeCommand == "s"
                let c1: CGPoint
                if let prev = lastCubicControl {
                    c1 = CGPoint(x: 2 * current.x - prev.x, y: 2 * current.y - prev.y)
                } else {
                    c1 = current
                }
                let c2 = isRel ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
                let end = isRel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addCurve(to: end, control1: c1, control2: c2)
                current = end
                lastCubicControl = c2
                lastQuadControl = nil

            case "Q", "q":
                guard let x1 = scanner.readNumber(), let y1 = scanner.readNumber(),
                    let x = scanner.readNumber(), let y = scanner.readNumber()
                else { break parseLoop }
                let isRel = activeCommand == "q"
                let c = isRel ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
                let end = isRel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addQuadCurve(to: end, control: c)
                current = end
                lastQuadControl = c
                lastCubicControl = nil

            case "T", "t":
                guard let x = scanner.readNumber(), let y = scanner.readNumber() else { break parseLoop }
                let isRel = activeCommand == "t"
                let c: CGPoint
                if let prev = lastQuadControl {
                    c = CGPoint(x: 2 * current.x - prev.x, y: 2 * current.y - prev.y)
                } else {
                    c = current
                }
                let end = isRel ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addQuadCurve(to: end, control: c)
                current = end
                lastQuadControl = c
                lastCubicControl = nil

            case "A", "a":
                guard let rx = scanner.readNumber(), let ry = scanner.readNumber(),
                    let rotation = scanner.readNumber(),
                    let largeArc = scanner.readFlag(), let sweep = scanner.readFlag(),
                    let x = scanner.readNumber(), let y = scanner.readNumber()
                else { break parseLoop }
                let end = activeCommand == "a" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                addSVGArc(
                    to: &path,
                    from: current,
                    to: end,
                    rx: abs(rx),
                    ry: abs(ry),
                    xAxisRotationDegrees: rotation,
                    largeArc: largeArc,
                    sweep: sweep
                )
                current = end
                lastCubicControl = nil
                lastQuadControl = nil

            case "Z", "z":
                path.closeSubpath()
                current = subpathStart
                lastCubicControl = nil
                lastQuadControl = nil
                command = nil

            default:
                break parseLoop
            }

            if scanner.position == loopStart {
                break parseLoop
            }
        }
        return path
    }

    /// W3C SVG 1.1 Implementation Notes F.6.5/F.6.6 endpoint-to-center elliptical arc conversion
    /// approximated with cubic Bezier segments (<= 90 degrees per segment).
    private static func addSVGArc(
        to path: inout Path,
        from start: CGPoint,
        to end: CGPoint,
        rx inputRx: CGFloat,
        ry inputRy: CGFloat,
        xAxisRotationDegrees: CGFloat,
        largeArc: Bool,
        sweep: Bool
    ) {
        if start == end { return }
        guard start.x.isFinite, start.y.isFinite, end.x.isFinite, end.y.isFinite,
            inputRx.isFinite, inputRy.isFinite, xAxisRotationDegrees.isFinite
        else { return }
        guard inputRx > 0, inputRy > 0 else {
            path.addLine(to: end)
            return
        }

        let phi = xAxisRotationDegrees * .pi / 180.0
        let cosPhi = cos(phi)
        let sinPhi = sin(phi)

        let dx2 = (start.x - end.x) * 0.5
        let dy2 = (start.y - end.y) * 0.5
        let x1p = cosPhi * dx2 + sinPhi * dy2
        let y1p = -sinPhi * dx2 + cosPhi * dy2

        var rx = inputRx
        var ry = inputRy
        let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
        guard lambda.isFinite else {
            path.addLine(to: end)
            return
        }
        if lambda > 1.0 {
            let root = sqrt(lambda)
            rx *= root
            ry *= root
        }

        let rx2 = rx * rx
        let ry2 = ry * ry
        let x1p2 = x1p * x1p
        let y1p2 = y1p * y1p
        guard rx2.isFinite, ry2.isFinite, x1p2.isFinite, y1p2.isFinite else {
            path.addLine(to: end)
            return
        }

        let numerator = max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2)
        let denominator = rx2 * y1p2 + ry2 * x1p2
        guard numerator.isFinite, denominator.isFinite else {
            path.addLine(to: end)
            return
        }
        let factor = denominator == 0 ? 0 : sqrt(numerator / denominator) * (largeArc == sweep ? -1.0 : 1.0)

        let cxp = factor * (rx * y1p / ry)
        let cyp = factor * (-ry * x1p / rx)

        let cx = cosPhi * cxp - sinPhi * cyp + (start.x + end.x) * 0.5
        let cy = sinPhi * cxp + cosPhi * cyp + (start.y + end.y) * 0.5
        guard cxp.isFinite, cyp.isFinite, cx.isFinite, cy.isFinite else {
            path.addLine(to: end)
            return
        }

        func vectorAngle(ux: CGFloat, uy: CGFloat, vx: CGFloat, vy: CGFloat) -> CGFloat {
            let dot = ux * vx + uy * vy
            let mag = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
            guard dot.isFinite, mag.isFinite, mag > 0 else { return 0 }
            let clamped = max(-1.0, min(1.0, dot / mag))
            let angle = acos(clamped)
            guard angle.isFinite else { return 0 }
            return (ux * vy - uy * vx) < 0 ? -angle : angle
        }

        let ux = (x1p - cxp) / rx
        let uy = (y1p - cyp) / ry
        let vx = (-x1p - cxp) / rx
        let vy = (-y1p - cyp) / ry

        let startAngle = vectorAngle(ux: 1, uy: 0, vx: ux, vy: uy)
        var deltaAngle = vectorAngle(ux: ux, uy: uy, vx: vx, vy: vy)

        if !sweep && deltaAngle > 0 {
            deltaAngle -= 2 * .pi
        } else if sweep && deltaAngle < 0 {
            deltaAngle += 2 * .pi
        }

        guard startAngle.isFinite, deltaAngle.isFinite else {
            path.addLine(to: end)
            return
        }
        let rawSegments = ceil(abs(deltaAngle) / (.pi * 0.5))
        guard rawSegments.isFinite else {
            path.addLine(to: end)
            return
        }
        let segments = max(1, min(64, Int(rawSegments)))
        let step = deltaAngle / CGFloat(segments)
        let alpha = (4.0 / 3.0) * tan(step * 0.25)
        guard step.isFinite, alpha.isFinite else {
            path.addLine(to: end)
            return
        }

        var angle = startAngle
        for _ in 0..<segments {
            let nextAngle = angle + step
            let cosA = cos(angle)
            let sinA = sin(angle)
            let cosB = cos(nextAngle)
            let sinB = sin(nextAngle)

            let p1x = cosA - alpha * sinA
            let p1y = sinA + alpha * cosA
            let p2x = cosB + alpha * sinB
            let p2y = sinB - alpha * cosB

            let c1 = CGPoint(
                x: cx + cosPhi * (rx * p1x) - sinPhi * (ry * p1y),
                y: cy + sinPhi * (rx * p1x) + cosPhi * (ry * p1y)
            )
            let c2 = CGPoint(
                x: cx + cosPhi * (rx * p2x) - sinPhi * (ry * p2y),
                y: cy + sinPhi * (rx * p2x) + cosPhi * (ry * p2y)
            )
            let p = CGPoint(
                x: cx + cosPhi * (rx * cosB) - sinPhi * (ry * sinB),
                y: cy + sinPhi * (rx * cosB) + cosPhi * (ry * sinB)
            )

            path.addCurve(to: p, control1: c1, control2: c2)
            angle = nextAngle
        }
    }

    private struct Scanner {
        private let chars: [Character]
        private var index: Int = 0

        init(_ string: String) {
            self.chars = Array(string)
        }

        var isAtEnd: Bool { index >= chars.count }
        var position: Int { index }

        mutating func skipSeparators() {
            while index < chars.count {
                let c = chars[index]
                if c == " " || c == "\t" || c == "\n" || c == "\r" || c == "," {
                    index += 1
                } else {
                    break
                }
            }
        }

        mutating func readCommand() -> Character? {
            skipSeparators()
            guard index < chars.count else { return nil }
            let c = chars[index]
            if c.isLetter {
                index += 1
                return c
            }
            return nil
        }

        mutating func readFlag() -> Bool? {
            skipSeparators()
            guard index < chars.count else { return nil }
            let c = chars[index]
            if c == "0" {
                index += 1
                return false
            }
            if c == "1" {
                index += 1
                return true
            }
            return nil
        }

        mutating func readNumber() -> CGFloat? {
            skipSeparators()
            guard index < chars.count else { return nil }
            let start = index
            var hasDot = false
            var hasDigits = false

            if chars[index] == "+" || chars[index] == "-" {
                index += 1
            }
            while index < chars.count {
                let c = chars[index]
                if c.isNumber {
                    hasDigits = true
                    index += 1
                } else if c == "." && !hasDot {
                    hasDot = true
                    index += 1
                } else {
                    break
                }
            }
            if hasDigits, index < chars.count, (chars[index] == "e" || chars[index] == "E") {
                let expMark = index
                index += 1
                if index < chars.count, (chars[index] == "+" || chars[index] == "-") {
                    index += 1
                }
                var expDigits = false
                while index < chars.count, chars[index].isNumber {
                    expDigits = true
                    index += 1
                }
                if !expDigits {
                    index = expMark
                }
            }
            guard hasDigits else {
                index = start
                return nil
            }
            guard let parsed = Double(String(chars[start..<index])), parsed.isFinite, abs(parsed) <= 1e9 else {
                return nil
            }
            return CGFloat(parsed)
        }
    }
}
#endif
