import VelaTestSupport
import XCTest

@MainActor
final class LocalizationUITests: XCTestCase {
    func testZhHansLaunchRendersChineseOnboardingShellAndLanguageRow() throws {
        let token = "l10n-zh-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token, serverId: "srv-l10n")
        defer { server.stop() }

        let app = launchCleanApp(language: "zh-Hans", locale: "zh_Hans_CN", settingsTabTitle: "设置")
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "认识 Vela。", timeout: 5))

        pair(app: app, port: server.port, token: token, expectedPage3Title: "查看成果。")

        // Verify localized native tabs ("收件箱", "Agents", "设置")
        XCTAssertTrue(app.tabBars.buttons["收件箱"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.tabBars.buttons["Agents"].exists)
        let settingsTab = app.tabBars.buttons["设置"]
        XCTAssertTrue(settingsTab.exists)

        settingsTab.tap()
        let languageRow = app.buttons["settingsLanguageRow"]
        XCTAssertTrue(languageRow.waitForExistence(timeout: 5))
        XCTAssertTrue(languageRow.label.contains("语言"), "Expected Chinese Language label, got: \(languageRow.label)")
        XCTAssertTrue(languageRow.label.contains("简体中文"), "Expected autonym 简体中文, got: \(languageRow.label)")

        // Clean up paired Keychain credentials so Simulator starts fresh.
        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 5))
        unpair.tap()
        XCTAssertTrue(app.buttons["connectBridge"].waitForExistence(timeout: 6))
    }

    func testEnglishLaunchRendersEnglishOnboardingShellAndLanguageRow() throws {
        let token = "l10n-en-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token, serverId: "srv-l10n")
        defer { server.stop() }

        let app = launchCleanApp(language: "en", locale: "en_US", settingsTabTitle: "Settings")
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "Meet Vela.", timeout: 5))

        pair(app: app, port: server.port, token: token, expectedPage3Title: "See the result.")

        XCTAssertTrue(app.tabBars.buttons["Inbox"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.tabBars.buttons["Agents"].exists)
        let settingsTab = app.tabBars.buttons["Settings"]
        XCTAssertTrue(settingsTab.exists)

        settingsTab.tap()
        let languageRow = app.buttons["settingsLanguageRow"]
        XCTAssertTrue(languageRow.waitForExistence(timeout: 5))
        XCTAssertTrue(languageRow.label.contains("Language"), "Expected English Language label, got: \(languageRow.label)")
        XCTAssertTrue(languageRow.label.contains("English"), "Expected autonym English, got: \(languageRow.label)")

        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 5))
        unpair.tap()
        XCTAssertTrue(app.buttons["connectBridge"].waitForExistence(timeout: 6))
    }
}
