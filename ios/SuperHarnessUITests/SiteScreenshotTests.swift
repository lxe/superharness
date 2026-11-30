import XCTest

/// Takes the demo-mode screenshots used on superharness.tech. Runs only when the test runner
/// gets TEST_RUNNER_SH_SITE_SHOTS_DIR (a folder on the Mac; the simulator can write to it).
/// Before running: `xcrun simctl status_bar <sim> override --time 9:41 ...` and
/// `xcrun simctl ui <sim> content_size small`, on an iPhone 17 Pro simulator.
final class SiteScreenshotTests: XCTestCase {
    private var outDir: String { ProcessInfo.processInfo.environment["SH_SITE_SHOTS_DIR"] ?? "" }

    override func setUpWithError() throws {
        try XCTSkipIf(outDir.isEmpty, "set TEST_RUNNER_SH_SITE_SHOTS_DIR to take the site screenshots")
        continueAfterFailure = true
    }

    private func launch(session: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launchEnvironment["SH_INITIAL_SESSION_ID"] = session
        app.launch()
        sleep(4)
        return app
    }

    private func save(_ name: String) {
        let png = XCUIScreen.main.screenshot().pngRepresentation
        try? png.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png"))
    }

    func testChat() {
        _ = launch(session: "antigravity:agy-ios-companion")
        save("chat")
    }

    func testQuestionAndModelPicker() {
        let app = launch(session: "codex:cx-control-server")
        save("question")
        let picker = app.descendants(matching: .any)["composer.model"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap()
        sleep(2)
        save("model-picker")
    }
}
