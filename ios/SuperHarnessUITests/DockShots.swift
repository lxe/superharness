import XCTest

/// Screenshot of the harness dock (the edge-to-edge glass strip). Runs only with TEST_RUNNER_SH_SITE_SHOTS_DIR set.
final class DockShots: XCTestCase {
    private var outDir: String { ProcessInfo.processInfo.environment["SH_SITE_SHOTS_DIR"] ?? "" }

    override func setUpWithError() throws {
        try XCTSkipIf(outDir.isEmpty, "set TEST_RUNNER_SH_SITE_SHOTS_DIR")
    }

    private func shoot(style: String, name: String, selectFirst: Bool = false) {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()
        sleep(4)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png"))
        app.terminate()
    }

    func testDocks() {
        shoot(style: "", name: "dock")
    }
}
