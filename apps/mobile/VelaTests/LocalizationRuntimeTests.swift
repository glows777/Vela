import Foundation
import VelaProtocol
@testable import Vela
@testable import VelaUI
import XCTest

/// Verifies Xcode-compiled `.xcstrings` bundles at runtime inside `Vela.app` on iOS Simulator
/// using default `Bundle.module` (for `VelaUI`) and `Bundle.main` (for `Vela` + `InfoPlist`).
final class LocalizationRuntimeTests: XCTestCase {
    func testVelaUIBundleModuleResolvesZhHansAndPluralsDirectly() {
        let en = Locale(identifier: "en")
        let zh = Locale(identifier: "zh-Hans")

        // Uses default `bundle: .module` directly — proves Xcode compiled Localizable.xcstrings into VelaMobile_VelaUI.bundle!
        XCTAssertEqual(VelaL10n.tr("Inbox", locale: en), "Inbox")
        XCTAssertEqual(VelaL10n.tr("Inbox", locale: zh), "收件箱")
        XCTAssertEqual(VelaL10n.tr("Needs You", locale: zh), "待你确认")
        XCTAssertEqual(VelaL10n.tr("Settings", locale: zh), "设置")
        XCTAssertEqual(VelaL10n.tr("Language", locale: zh), "语言")
        XCTAssertEqual(VelaL10n.tr("Agents", locale: zh), "Agents")

        // LocalizedStringResource via Bundle.module
        XCTAssertEqual(String(localized: VelaL10n.r("Connect to Host Bridge", locale: zh)), "连接宿主桥接")
        XCTAssertEqual(String(localized: VelaL10n.r("Connect to Host Bridge", locale: en)), "Connect to Host Bridge")

        // Plurals via Bundle.module (.stringsdict compiled by Xcode)
        XCTAssertEqual(
            VelaL10n.tr("Workspace Inspector, \(1) changed files", locale: en),
            "Workspace Inspector, 1 changed file"
        )
        XCTAssertEqual(
            VelaL10n.tr("Workspace Inspector, \(2) changed files", locale: en),
            "Workspace Inspector, 2 changed files"
        )
        XCTAssertEqual(
            VelaL10n.tr("Workspace Inspector, \(2) changed files", locale: zh),
            "工作区检查器，2 个已变更文件"
        )
        XCTAssertEqual(VelaL10n.formatHostSummary(hostCount: 1, liveCount: 4, locale: en), "1 host · 4 live")
        XCTAssertEqual(VelaL10n.formatHostSummary(hostCount: 2, liveCount: 4, locale: zh), "2 台主机 · 4 运行中")
    }

    func testMainBundleResolvesVelaAppAndInfoPlistZhHans() {
        let zh = Locale(identifier: "zh-Hans")
        let en = Locale(identifier: "en")
        let mainBundle = LocalizedStringResource.BundleDescription.atURL(Bundle.main.bundleURL)

        XCTAssertTrue(Bundle.main.localizations.contains("zh-Hans"), "Vela.app must include zh-Hans localization")
        XCTAssertEqual(String(localized: LocalizedStringResource("Meet Vela.", locale: en, bundle: mainBundle)), "Meet Vela.")
        XCTAssertEqual(String(localized: LocalizedStringResource("Meet Vela.", locale: zh, bundle: mainBundle)), "认识 Vela。")
        XCTAssertEqual(String(localized: LocalizedStringResource("Get started", locale: zh, bundle: mainBundle)), "开始使用")

        // InfoPlist.strings compiled from InfoPlist.xcstrings
        let cameraZh = String(
            localized: LocalizedStringResource("NSCameraUsageDescription", table: "InfoPlist", locale: zh, bundle: mainBundle)
        )
        XCTAssertTrue(cameraZh.contains("二维码"), "Expected zh-Hans camera usage description, got: \(cameraZh)")
        XCTAssertTrue(cameraZh.contains("Tailscale"))
    }
}
