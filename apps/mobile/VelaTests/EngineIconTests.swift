import SwiftUI
import VelaProtocol
import VelaUI
import XCTest

final class EngineIconTests: XCTestCase {
    func testAllFiveBrandVectorIconsGenerateNonEmptyBoundedPaths() {
        let canvas = CGRect(x: 0, y: 0, width: 24, height: 24)
        let tolerance: CGFloat = 1.0

        let shapes: [(String, Path)] = [
            ("claude", SVGPathShape(pathData: EngineVectorPaths.claude, viewBox: CGRect(x: 0, y: 0, width: 24, height: 24)).path(in: canvas)),
            ("codex", SVGPathShape(pathData: EngineVectorPaths.codex, viewBox: CGRect(x: 2.5, y: 2.5, width: 19, height: 19)).path(in: canvas)),
            ("piTop", SVGPathShape(pathData: EngineVectorPaths.piTop, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("piLeft", SVGPathShape(pathData: EngineVectorPaths.piLeft, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("piRight", SVGPathShape(pathData: EngineVectorPaths.piRight, viewBox: CGRect(x: 110, y: 110, width: 580, height: 580)).path(in: canvas)),
            ("antigravity", SVGPathShape(pathData: EngineVectorPaths.antigravity, viewBox: CGRect(x: 0, y: 0, width: 24, height: 24)).path(in: canvas)),
            ("velaPrimary", VelaPrimarySailShape().path(in: canvas)),
            ("velaSecondary", VelaSecondarySailShape().path(in: canvas)),
        ]

        for (name, path) in shapes {
            XCTAssertFalse(path.isEmpty, "\(name) SVG path must not be empty")
            let bounds = path.boundingRect
            XCTAssertGreaterThan(bounds.width, 2.0, "\(name) width should be visible")
            XCTAssertGreaterThan(bounds.height, 2.0, "\(name) height should be visible")
            XCTAssertGreaterThanOrEqual(bounds.minX, canvas.minX - tolerance, "\(name) minX out of canvas")
            XCTAssertGreaterThanOrEqual(bounds.minY, canvas.minY - tolerance, "\(name) minY out of canvas")
            XCTAssertLessThanOrEqual(bounds.maxX, canvas.maxX + tolerance, "\(name) maxX out of canvas")
            XCTAssertLessThanOrEqual(bounds.maxY, canvas.maxY + tolerance, "\(name) maxY out of canvas")
        }
    }

    func testEngineIconKindResolutionMatchesDesktopAliases() {
        XCTAssertEqual(EngineIconKind.resolve("claude-code"), .claude)
        XCTAssertEqual(EngineIconKind.resolve("codex"), .codex)
        XCTAssertEqual(EngineIconKind.resolve("pi"), .pi)
        XCTAssertEqual(EngineIconKind.resolve("antigravity"), .agy)
        XCTAssertEqual(EngineIconKind.resolve("agy"), .agy)
        XCTAssertEqual(EngineIconKind.resolve("vela"), .vela)
        XCTAssertEqual(EngineIconKind.resolve("zsh"), .shell)
        XCTAssertEqual(EngineIconKind.resolve(nil), .shell)
    }

    func testMonoThemeTextSizesAndAppearances() {
        XCTAssertEqual(ChatTextSize.small.pointSize, 12)
        XCTAssertEqual(ChatTextSize.default.pointSize, 14)
        XCTAssertEqual(ChatTextSize.large.pointSize, 16)
        XCTAssertEqual(ChatTextSize.xl.pointSize, 18)

        XCTAssertNil(MonoAppearance.system.colorScheme)
        XCTAssertEqual(MonoAppearance.light.colorScheme, .light)
        XCTAssertEqual(MonoAppearance.dark.colorScheme, .dark)
    }
}
