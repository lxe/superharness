import XCTest

/// Screenshots of the long-press menu (Fork, Move to Section, Move to Folder) and a forked
/// thread's divider in demo mode. Runs only with TEST_RUNNER_SH_SITE_SHOTS_DIR set.
final class ForkMenuShots: XCTestCase {
    private var outDir: String { ProcessInfo.processInfo.environment["SH_SITE_SHOTS_DIR"] ?? "" }

    override func setUpWithError() throws {
        try XCTSkipIf(outDir.isEmpty, "set TEST_RUNNER_SH_SITE_SHOTS_DIR")
        continueAfterFailure = true
    }

    private func save(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png"))
    }

    func testForkFromLongPress() {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()
        sleep(3)
        let row = app.staticTexts["Add Tailscale bind & /api/bootstrap"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        row.press(forDuration: 1.0)
        sleep(1)
        save("menu")
        let fork = app.buttons["Fork"].firstMatch
        XCTAssertTrue(fork.waitForExistence(timeout: 3))
        fork.tap()
        sleep(3)
        save("forked-thread")
        XCTAssertTrue(app.descendants(matching: .any)["thread.forkDivider"].firstMatch.waitForExistence(timeout: 5))
    }
}
