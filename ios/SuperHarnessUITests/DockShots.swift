import XCTest

/// Screenshot of the harness dock in demo mode (seven harnesses: two rows).
/// Runs only with TEST_RUNNER_SH_SITE_SHOTS_DIR set.
final class DockShots: XCTestCase {
    private var outDir: String { ProcessInfo.processInfo.environment["SH_SITE_SHOTS_DIR"] ?? "" }

    override func setUpWithError() throws {
        try XCTSkipIf(outDir.isEmpty, "set TEST_RUNNER_SH_SITE_SHOTS_DIR")
    }

    func testDock() {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()
        sleep(4)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("dock.png"))
    }
}
