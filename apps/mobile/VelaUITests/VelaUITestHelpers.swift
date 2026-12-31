import XCTest

@MainActor
extension XCTestCase {
    func launchCleanApp(
        language: String = "en",
        locale: String = "en_US",
        settingsTabTitle: String = "Settings",
        verifyHeadline: Bool = false
    ) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(\(language))", "-AppleLocale", locale]
        app.launch()
        if app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
            if verifyHeadline && !app.staticTexts["pageTitle"].exists {
                XCTFail("The onboarding headline is missing.")
            }
            return app
        }
        // Self-heal if a prior interrupted run left paired credentials in Simulator Keychain.
        if app.tabBars.buttons[settingsTabTitle].waitForExistence(timeout: 2) {
            app.tabBars.buttons[settingsTabTitle].tap()
            let unpair = app.buttons["unpairBridge"]
            XCTAssertTrue(unpair.waitForExistence(timeout: 5))
            unpair.tap()
        }
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
        app.buttons["replay"].tap()
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        if verifyHeadline && !app.staticTexts["pageTitle"].exists {
            XCTFail("The onboarding headline is missing.")
        }
        return app
    }

    func pair(
        app: XCUIApplication,
        port: UInt16,
        token: String,
        expectedPage3Title: String = "See the result."
    ) {
        app.buttons["page3"].tap()
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: expectedPage3Title, timeout: 5))
        app.buttons["enter"].tap()

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 6))
        urlField.tap()
        urlField.typeText("http://127.0.0.1:\(port)")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText(token)

        if app.buttons["doneEditing"].exists {
            app.buttons["doneEditing"].tap()
        }

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 4))
        XCTAssertTrue(connect.isEnabled)
        connect.tap()
        XCTAssertTrue(app.buttons["connectionPill"].waitForExistence(timeout: 8))
    }

    func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
