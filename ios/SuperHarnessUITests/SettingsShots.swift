import XCTest

/// Screenshots of Settings: the category list and each category's page, in demo mode.
/// Runs only with TEST_RUNNER_SH_SITE_SHOTS_DIR set.
final class SettingsShots: XCTestCase {
    private var outDir: String { ProcessInfo.processInfo.environment["SH_SITE_SHOTS_DIR"] ?? "" }

    override func setUpWithError() throws {
        try XCTSkipIf(outDir.isEmpty, "set TEST_RUNNER_SH_SITE_SHOTS_DIR")
        continueAfterFailure = true
    }

    private func save(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png"))
    }

    func testCategoriesAndPages() {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launchEnvironment["SH_MOCK_MACHINES"] = "Studio,MacBook Pro"
        app.launch()
        sleep(3)
        let status = app.descendants(matching: .any)["header.status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 8))
        status.tap()
        sleep(1)
        let settingsItem = app.buttons["Settings"].firstMatch
        if settingsItem.waitForExistence(timeout: 2) { settingsItem.tap() }
        sleep(2)
        save("settings")
        for category in ["connections", "harnesses", "appearance", "general"] {
            let row = app.descendants(matching: .any)["settings.category.\(category)"].firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 4), category)
            row.tap()
            sleep(2)
            save("settings-\(category)")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            sleep(1)
        }
    }
}
