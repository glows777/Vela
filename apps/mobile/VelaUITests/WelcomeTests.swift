import XCTest

@MainActor
final class WelcomeTests: XCTestCase {
    private func startTour() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        if !app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
            app.buttons["replay"].tap()
        }
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        if !app.staticTexts["pageTitle"].exists { XCTFail("The onboarding headline is missing.") }
        return app
    }

    private func expect(_ title: String, in app: XCUIApplication) {
        let heading = app.staticTexts["pageTitle"]
        XCTAssertTrue(heading.wait(for: \.label, toEqual: title, timeout: 5))
    }

    func testPhysicalPrinterControls() {
        let app = startTour()
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        point(0.25, 0.416).tap()
        expect("One task per topic.", in: app)
        point(0.65, 0.465).press(
            forDuration: 0.1, thenDragTo: point(0.65, 0.344), withVelocity: 90, thenHoldForDuration: 0.12)
        expect("See the result.", in: app)
        point(0.65, 0.465).press(
            forDuration: 0.1, thenDragTo: point(0.65, 0.62), withVelocity: 118, thenHoldForDuration: 0.13)
        expect("One task per topic.", in: app)
        app.buttons["page1"].tap()
        expect("Meet Vela.", in: app)
    }

    func testHandFeedAndResume() {
        let app = startTour()
        let center = app.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.37))
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.165))
        center.press(forDuration: 0.1, thenDragTo: top, withVelocity: 184, thenHoldForDuration: 0.18)
        expect("One task per topic.", in: app)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 8))
        app.activate()
        expect("One task per topic.", in: app)
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.87, dy: 0.37))
        center.press(forDuration: 0.12, thenDragTo: right, withVelocity: 190, thenHoldForDuration: 0.24)
        expect("Meet Vela.", in: app)
        XCTAssertTrue(app.buttons["sound"].isHittable)
        app.buttons["motion"].tap()
        XCTAssertEqual(app.buttons["motion"].label, "Resume motion")
        let page3 = app.buttons["page3"]
        XCTAssertTrue(page3.wait(for: \.isHittable, toEqual: true, timeout: 5))
        page3.tap()
        expect("See the result.", in: app)
        app.buttons["page1"].tap()
        app.buttons["motion"].tap()
        expect("Meet Vela.", in: app)
    }

    func testPressToPairAndReplay() {
        let app = startTour()
        let enter = app.buttons["enter"]
        expect("Meet Vela.", in: app)
        enter.tap()
        expect("One task per topic.", in: app)
        enter.tap()
        expect("See the result.", in: app)
        enter.tap()

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 6))
        XCTAssertFalse(connect.isEnabled)
        XCTAssertTrue(app.buttons["scanQR"].exists)
        XCTAssertTrue(app.buttons["pasteLink"].exists)

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 4))
        urlField.tap()
        urlField.typeText("https://bridge.example.test:8443")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText("test-token-value")

        XCTAssertTrue(connect.isEnabled)

        let doneEditing = app.buttons["doneEditing"]
        if doneEditing.exists {
            doneEditing.tap()
        }

        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 4))
        app.buttons["replay"].tap()
        expect("Meet Vela.", in: app)

        let page3 = app.buttons["page3"]
        XCTAssertTrue(page3.wait(for: \.isHittable, toEqual: true, timeout: 5))
        page3.tap()
        expect("See the result.", in: app)
        enter.tap()
        XCTAssertTrue(connect.waitForExistence(timeout: 5))

        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 5))
        app.buttons["replay"].tap()
        expect("Meet Vela.", in: app)
    }
}
