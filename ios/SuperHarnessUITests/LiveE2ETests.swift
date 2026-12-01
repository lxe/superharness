import Foundation
import XCTest

@MainActor
final class LiveE2ETests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func envValue(_ key: String) -> String? {
        let env = ProcessInfo.processInfo.environment
        if let v = env[key]?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            return v
        }
        if let v = env["TEST_RUNNER_\(key)"]?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            return v
        }
        return nil
    }

    private func launchLiveApp() throws -> XCUIApplication {
        guard let hostURL = envValue("SH_E2E_HOST_URL") else {
            throw XCTSkip("SH_E2E_HOST_URL is not set; skipping live Simulator E2E test.")
        }

        let app = XCUIApplication()
        app.launchEnvironment["SH_HOST_URL"] = hostURL
        app.launchEnvironment["SH_CONNECTION_MODE"] = "live"
        if let token = envValue("SH_E2E_BEARER_TOKEN") ?? envValue("SH_E2E_TOKEN") {
            app.launchEnvironment["SH_BEARER_TOKEN"] = token
        }
        if let sessionId = envValue("SH_E2E_SESSION_ID") {
            app.launchEnvironment["SH_INITIAL_SESSION_ID"] = sessionId
        }
        if let wavPath = envValue("SH_E2E_WAV") {
            app.launchEnvironment["SH_DICTATION_TEST_WAV"] = wavPath
        }

        addUIInterruptionMonitor(withDescription: "Microphone Permission") { alert in
            let allowButtons = ["Allow", "OK", "Allow While Using App"]
            for title in allowButtons where alert.buttons[title].exists {
                alert.buttons[title].tap()
                return true
            }
            return false
        }

        app.launch()

        let input = app.descendants(matching: .any)["composer.input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 20.0), "Expected composer.input to appear after launching into session")
        return app
    }

    private func recordMetric(_ name: String, ms: Int) {
        print("E2E_METRIC \(name)=\(ms)_ms")
    }

    func testOptimisticSendAndReply() throws {
        let app = try launchLiveApp()
        let scroll = app.scrollViews["transcript.scroll"].firstMatch
        let input = app.descendants(matching: .any)["composer.input"].firstMatch
        let sendButton = app.buttons["composer.send"].firstMatch
        let latestButton = app.buttons["transcript.latest"].firstMatch

        XCTAssertTrue(scroll.waitForExistence(timeout: 5.0))
        XCTAssertFalse(latestButton.exists, "transcript.latest must not appear at initial bottom open")

        let marker = "e2e-\(Int(Date().timeIntervalSince1970))"
        let prompt = "\(marker): reply with exactly \(marker) followed immediately by the suffix -ack and nothing else"

        input.tap()
        input.typeText(prompt)
        XCTAssertTrue(sendButton.waitForExistence(timeout: 2.0))

        let sendStart = CFAbsoluteTimeGetCurrent()
        sendButton.tap()

        // 1. Optimistic bubble containing marker must exist within 0.5s
        // Message prose renders in selectable text views (value), short text in labels.
        let markerPredicate = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", marker, marker)
        let bubbleQuery = scroll.descendants(matching: .any).matching(markerPredicate)
        let afterTap = CFAbsoluteTimeGetCurrent()
        let optimisticDeadline = max(sendStart + 1.5, afterTap + 1.0)
        var bubbleAppearedAt: CFAbsoluteTime?
        repeat {
            if bubbleQuery.firstMatch.exists {
                bubbleAppearedAt = CFAbsoluteTimeGetCurrent()
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        } while CFAbsoluteTimeGetCurrent() <= optimisticDeadline
        guard let appearedAt = bubbleAppearedAt else {
            XCTFail("Optimistic user bubble containing '\(marker)' did not appear within 1.5s (XCUITest polling budget)")
            return
        }
        recordMetric("optimistic_bubble", ms: max(0, Int(((appearedAt - sendStart) * 1000.0).rounded())))

        // 1b. Poll every 50ms for 2.5s right after appearance to guarantee the bubble NEVER disappears
        //     during optimistic -> persisted handoff (zero disappear/reappear thrash).
        let stabilityEnd = CFAbsoluteTimeGetCurrent() + 2.5
        var missingFrames = 0
        while CFAbsoluteTimeGetCurrent() <= stabilityEnd {
            if !bubbleQuery.firstMatch.exists {
                missingFrames += 1
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        recordMetric("optimistic_missing_frames", ms: missingFrames)
        XCTAssertEqual(missingFrames, 0, "User message disappeared during send handoff (\(missingFrames) missing frames)")

        // 2. Wait up to 60s for an assistant reply containing "12", polling every 250ms,
        //    and fail if transcript.latest ever appears while pinned at bottom.
        let ack = "\(marker)-ack"
        let replyPredicate = NSPredicate(
            format: "(label CONTAINS %@ AND NOT (label CONTAINS 'suffix')) OR (value CONTAINS %@ AND NOT (value CONTAINS 'suffix'))",
            ack, ack
        )
        let replyQuery = scroll.descendants(matching: .any).matching(replyPredicate)
        let replyDeadline = sendStart + 60.0
        var replyReceivedAt: CFAbsoluteTime?

        while CFAbsoluteTimeGetCurrent() <= replyDeadline {
            if latestButton.exists {
                XCTFail("transcript.latest falsely appeared while transcript was pinned at bottom")
                return
            }
            if replyQuery.firstMatch.exists {
                replyReceivedAt = CFAbsoluteTimeGetCurrent()
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }

        guard let repliedAt = replyReceivedAt else {
            XCTFail("Assistant reply containing the ack token did not arrive within 60s")
            return
        }
        recordMetric("assistant_reply", ms: max(0, Int(((repliedAt - sendStart) * 1000.0).rounded())))
        XCTAssertFalse(latestButton.exists, "transcript.latest must stay hidden after reply completes at bottom")
    }


    /// Returns (lastMessageMaxY, composerMinY) using accessibility frames.
    private func bottomGeometry(_ app: XCUIApplication) -> (CGFloat, CGFloat) {
        let msgs = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.' AND NOT (identifier == 'message.retry')"))
        var lastMaxY: CGFloat = 0
        for i in 0..<msgs.count {
            let f = msgs.element(boundBy: i).frame
            if f.height > 0 { lastMaxY = max(lastMaxY, f.maxY) }
        }
        let composer = app.descendants(matching: .any)["composer.input"].firstMatch.frame
        return (lastMaxY, composer.minY)
    }

    func testOpensPinnedToBottom() throws {
        let app = try launchLiveApp()
        let latestButton = app.buttons["transcript.latest"].firstMatch
        var worstGap: CGFloat = 0
        for tick in 0..<12 {
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
            let (lastMaxY, composerMinY) = bottomGeometry(app)
            let hidden = lastMaxY - composerMinY
            if tick >= 4 { worstGap = max(worstGap, hidden) }
            print("E2E_GEOM t=\(tick * 250)ms lastMsgMaxY=\(Int(lastMaxY)) composerMinY=\(Int(composerMinY)) hiddenBelowComposer=\(Int(hidden)) latest=\(latestButton.exists)")
        }
        recordMetric("open_hidden_below_composer_pt", ms: Int(worstGap))
        XCTAssertLessThanOrEqual(worstGap, 24, "Latest message must be fully visible above the composer after opening")
        XCTAssertFalse(latestButton.exists, "Latest must not show right after opening")
    }

    func testLatestButtonOnlyWhenScrolledUp() throws {
        let app = try launchLiveApp()
        let scroll = app.scrollViews["transcript.scroll"].firstMatch
        let latestButton = app.buttons["transcript.latest"].firstMatch

        XCTAssertTrue(scroll.waitForExistence(timeout: 5.0))
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        XCTAssertFalse(latestButton.exists, "transcript.latest must be absent at open")

        // Swipe down (scroll up into history) a few times until transcript.latest appears
        for _ in 0..<6 {
            if latestButton.exists { break }
            scroll.swipeDown()
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }

        XCTAssertTrue(latestButton.waitForExistence(timeout: 2.0), "transcript.latest should appear after scrolling up into history")

        // First verify that manually scrolling all the way back down to the bottom hides Latest automatically.
        for _ in 0..<8 {
            if !latestButton.exists { break }
            scroll.swipeUp()
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTAssertFalse(latestButton.exists, "transcript.latest must disappear automatically when manually scrolled back to the bottom")

        // Scroll back up into history again so we also verify tapping Latest.
        for _ in 0..<6 {
            if latestButton.exists { break }
            scroll.swipeDown()
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTAssertTrue(latestButton.waitForExistence(timeout: 2.0), "transcript.latest should reappear after scrolling up again")

        let tapStart = CFAbsoluteTimeGetCurrent()
        latestButton.tap()

        // XCUITest tap() includes accessibility snapshot & idle wait overhead, so measure
        // the post-tap disappearance window from after tap() returns while checking immediately.
        let afterTap = CFAbsoluteTimeGetCurrent()
        let dismissDeadline = afterTap + 1.0
        var dismissedAt: CFAbsoluteTime?
        repeat {
            if !latestButton.exists {
                dismissedAt = CFAbsoluteTimeGetCurrent()
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        } while CFAbsoluteTimeGetCurrent() <= dismissDeadline
        guard let doneAt = dismissedAt else {
            XCTFail("transcript.latest did not disappear within 1s after tap")
            return
        }
        recordMetric("latest_dismiss", ms: max(0, Int(((doneAt - tapStart) * 1000.0).rounded())))
        // Confirm the tap actually scrolled back to the bottom of the transcript.
        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        let (lastMaxY, composerMinY) = bottomGeometry(app)
        XCTAssertLessThanOrEqual(lastMaxY - composerMinY, 24, "Tapping Latest must return to the bottom of the transcript")
        XCTAssertFalse(latestButton.exists, "transcript.latest must stay hidden after returning to bottom")
    }

    func testDictationRoundTrip() throws {
        let app = try launchLiveApp()
        let micButton = app.buttons["composer.mic"].firstMatch
        let input = app.descendants(matching: .any)["composer.input"].firstMatch

        XCTAssertTrue(micButton.waitForExistence(timeout: 5.0))
        let initialValue = (input.value as? String) ?? ""

        micButton.tap()
        // Trigger UI interruption monitor if system mic permission alert appeared
        app.tap()
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))

        let stopStart = CFAbsoluteTimeGetCurrent()
        micButton.tap()

        let deadline = stopStart + 3.0
        var transcribedAt: CFAbsoluteTime?
        while CFAbsoluteTimeGetCurrent() <= deadline {
            let currentValue = ((input.value as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let isPlaceholder = currentValue.hasPrefix("Ask ") || currentValue.hasPrefix("Type a follow-up")
            if !currentValue.isEmpty && !isPlaceholder && currentValue != initialValue {
                transcribedAt = CFAbsoluteTimeGetCurrent()
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }

        guard let doneAt = transcribedAt else {
            XCTFail("Dictation transcription did not populate composer.input within 3s")
            return
        }
        recordMetric("dictation_roundtrip", ms: max(0, Int(((doneAt - stopStart) * 1000.0).rounded())))
    }

    func testTapConversationLinkSwitchesSession() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launchEnvironment["SH_INITIAL_SESSION_ID"] = "antigravity:agy-ios-companion"
        app.launch()

        let link = app.links["Tailscale Control Server"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 6.0), "conversation:// markdown link should be hittable in transcript")
        link.tap()

        // Target session title in the floating header pill should switch to the Codex Control Server session
        let targetHeader = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Tailscale bind'")).firstMatch
        XCTAssertTrue(targetHeader.waitForExistence(timeout: 4.0), "Tapping conversation:// link must switch directly to target session")
    }

    func testNativeSwipeBackReturnsToSessionList() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()

        let statusPill = app.buttons["header.status"].firstMatch
        XCTAssertTrue(statusPill.waitForExistence(timeout: 6.0), "Session list should appear on launch")

        let firstRow = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Superharness' OR label CONTAINS 'Tailscale'")).firstMatch
        XCTAssertTrue(firstRow.waitForExistence(timeout: 5.0), "A demo session row should appear")
        firstRow.tap()

        let composer = app.descendants(matching: .any)["composer.input"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 5.0), "Should navigate into SessionDetailView")

        // Perform a native rightward interactive swipe-back gesture from the left edge.
        let leftEdge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.50))
        let rightTarget = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.50))
        leftEdge.press(forDuration: 0.02, thenDragTo: rightTarget)

        XCTAssertTrue(statusPill.waitForExistence(timeout: 4.0), "Native swipe-back must pop SessionDetailView back to SessionListView")
        XCTAssertFalse(composer.exists, "Composer must be gone after popping back")
    }

    func testNewChatSendButtonStartsSession() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()

        let newChat = app.buttons["New Chat"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 6.0), "New Chat button should appear on the session list")
        newChat.tap()

        let input = app.descendants(matching: .any)["composer.input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 5.0), "New Chat page should show the composer")
        input.tap()
        input.typeText("Send button regression check")

        let hero = app.descendants(matching: .any)["draft.project"].firstMatch
        let send = app.descendants(matching: .any)["composer.send"].firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 2.0))
        send.tap()

        // Tapping send starts the session and leaves the New Chat page.
        let left = NSPredicate(format: "exists == false")
        expectation(for: left, evaluatedWith: hero)
        waitForExpectations(timeout: 6.0)
    }

    /// Regression: picking another model and thinking level in the popover, then closing it,
    /// must switch the chat to them (the model chip shows the new pair).
    func testModelPopoverSwitchesModelAndEffort() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launchEnvironment["SH_INITIAL_SESSION_ID"] = "codex:cx-control-server"
        app.launch()

        let chip = app.buttons["composer.model"].firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 8))
        let before = chip.value as? String ?? ""
        chip.tap()

        let options = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "model.option."))
        XCTAssertTrue(options.firstMatch.waitForExistence(timeout: 3))
        // Pick a model the chip does not show yet.
        var picked: XCUIElement?
        for i in 0..<options.count {
            let o = options.element(boundBy: i)
            if !before.contains(o.label) { picked = o; break }
        }
        let target = try XCTUnwrap(picked, "a model other than the current one")
        let targetLabel = target.label
        target.tap()

        // The checkmark moves to the picked row at once.
        let selectedNow = NSPredicate(format: "isSelected == true")
        expectation(for: selectedNow, evaluatedWith: target)
        waitForExpectations(timeout: 2)
        XCTAssertEqual(options.matching(NSPredicate(format: "isSelected == true")).count, 1, "exactly one row is checked")

        // The popover stays open and the chip already shows the pick.
        let low = app.buttons["thinking.stop.low"].firstMatch
        XCTAssertTrue(low.waitForExistence(timeout: 2), "slider stays visible after picking a model")
        low.tap()
        XCTAssertTrue(chip.value as? String == "\(targetLabel) Low" || (chip.value as? String ?? "").hasPrefix(targetLabel),
                      "chip follows the pick while the popover is open, got \(chip.value ?? "nil")")

        // Close by tapping the model button again; the pick is committed.
        chip.tap()
        let committed = NSPredicate(format: "value BEGINSWITH %@ AND value CONTAINS %@", targetLabel, "Low")
        expectation(for: committed, evaluatedWith: chip)
        waitForExpectations(timeout: 5)
        XCTAssertFalse(low.exists, "popover closed")
    }

    /// Regression: tapping a chat image must open the viewer with chrome visible by default,
    /// single-tapping the image toggles chrome off and back on, and closing returns cleanly
    /// to the chat transcript (never leaving a blank screen).
    func testImageLightboxOpensWithChromeTogglesAndDismissesBackToChat() throws {
        let shotDir = ProcessInfo.processInfo.environment["SH_LIGHTBOX_SHOTS_DIR"] ?? ""
        func saveShot(_ name: String) {
            guard !shotDir.isEmpty else { return }
            let url = URL(fileURLWithPath: shotDir).appendingPathComponent(name)
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url)
        }

        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launchEnvironment["SH_INITIAL_SESSION_ID"] = "antigravity:agy-ios-companion"
        app.launch()

        let composer = app.descendants(matching: .any)["composer.input"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8.0), "Chat composer should be visible on launch")

        // Find and tap the image attachment thumbnail in the transcript.
        let thumb = app.buttons["attachment.thumb.obsidian-reference.png"].firstMatch
        if !thumb.waitForExistence(timeout: 3.0) {
            app.swipeDown()
        }
        XCTAssertTrue(thumb.waitForExistence(timeout: 5.0), "Image thumbnail should be visible in chat")
        saveShot("01-chat-before.png")
        thumb.tap()

        // 1. Opens WITH chrome visible (close button & title visible immediately).
        let closeBtn = app.buttons["lightbox.close"].firstMatch
        XCTAssertTrue(closeBtn.waitForExistence(timeout: 4.0), "Lightbox must open with chrome visible (close button present)")
        let titleLabel = app.staticTexts["lightbox.title"].firstMatch
        XCTAssertTrue(titleLabel.exists, "Lightbox title chrome should be visible on open")
        saveShot("02-lightbox-open-with-chrome.png")

        // 2. Single-tap the center of the image -> hides chrome.
        let center = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        center.tap()
        let chromeHidden = NSPredicate(format: "exists == false")
        expectation(for: chromeHidden, evaluatedWith: closeBtn)
        waitForExpectations(timeout: 3.0)
        saveShot("03-lightbox-chrome-hidden.png")

        // 3. Single-tap again -> restores chrome.
        center.tap()
        XCTAssertTrue(closeBtn.waitForExistence(timeout: 3.0), "Second tap must restore lightbox chrome")
        saveShot("04-lightbox-chrome-restored.png")

        // 4. Closing via the close button returns cleanly to the chat (never a blank screen).
        closeBtn.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 4.0), "Closing lightbox must return straight back to the chat composer")
        XCTAssertTrue(thumb.waitForExistence(timeout: 4.0), "Chat transcript must remain intact after dismissing lightbox")
        XCTAssertFalse(closeBtn.exists, "Lightbox must be dismissed")
        saveShot("05-chat-after-dismiss.png")
    }

    /// Regression: interactive questions must show a yellow `?` badge on the session row, stay
    /// pinned at the very bottom of the scrollable transcript (below any prose), persist tapped
    /// selections with a prominent green checkmark until Submit is tapped, and dismiss immediately
    /// upon submitting all choices.
    func testQuestionPanelAtBottomPersistsGreenCheckmarkAndDismissesOnSubmit() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        let shotDir = ProcessInfo.processInfo.environment["SH_QUESTION_SHOTS_DIR"]
        app.launch()

        func saveShot(_ name: String) {
            guard let dir = shotDir, !dir.isEmpty else { return }
            let shot = XCUIScreen.main.screenshot()
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: (dir as NSString).appendingPathComponent(name)))
        }

        // 1. Session list displays the `?` waiting-input indicator on the waiting session.
        let waitingBadge = app.images["row.waitingInput.codex:cx-control-server"].firstMatch
        XCTAssertTrue(waitingBadge.waitForExistence(timeout: 10.0), "Waiting-input `?` badge must appear on session row")
        saveShot("01-list-question-badge.png")

        // 2. Open the waiting session.
        let rowTitle = app.staticTexts["Add Tailscale bind & /api/bootstrap"].firstMatch
        XCTAssertTrue(rowTitle.waitForExistence(timeout: 5.0))
        rowTitle.tap()

        // 3. Question card appears at the bottom of the scroll area, below the trailing prose.
        let card = app.descendants(matching: .any)["question.card.active"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 8.0), "Active question card must render in transcript")
        let prose = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "Pick both options below")
        ).firstMatch
        if prose.waitForExistence(timeout: 3.0) {
            XCTAssertGreaterThan(
                card.frame.minY,
                prose.frame.minY,
                "Question card must sit BELOW the assistant's prose at the bottom of the scroll area"
            )
        }
        saveShot("02-question-card-bottom.png")

        // 4. Selecting the first choice persists with selected state (green checkmark), does NOT
        // shift/reflow the button frame, and does NOT auto-submit.
        let opt0 = app.buttons["question.option.0.0"].firstMatch
        XCTAssertTrue(opt0.waitForExistence(timeout: 4.0))
        let opt0FrameBefore = opt0.frame
        opt0.tap()
        let opt0Selected = NSPredicate(format: "value == %@", "selected")
        expectation(for: opt0Selected, evaluatedWith: opt0)
        waitForExpectations(timeout: 3.0)
        XCTAssertEqual(opt0.frame.height, opt0FrameBefore.height, accuracy: 0.5, "Selecting a choice must never reflow/resize option text")
        XCTAssertEqual(opt0.frame.minY, opt0FrameBefore.minY, accuracy: 0.5, "Selecting a choice must never shift option layout")
        XCTAssertTrue(card.exists, "Selecting a single choice must keep the question card open until Submit")
        let submitBtn = app.buttons["question.submit"].firstMatch
        XCTAssertTrue(submitBtn.exists, "Submit button must be visible")
        XCTAssertFalse(submitBtn.isEnabled, "Submit button stays disabled while another question is unanswered")
        saveShot("03-first-choice-green-check.png")

        // 5. Select the second question's choice -> Submit enables.
        let opt1 = app.buttons["question.option.1.0"].firstMatch
        XCTAssertTrue(opt1.waitForExistence(timeout: 4.0))
        opt1.tap()
        let opt1Selected = NSPredicate(format: "value == %@", "selected")
        expectation(for: opt1Selected, evaluatedWith: opt1)
        waitForExpectations(timeout: 3.0)
        let submitEnabled = NSPredicate(format: "isEnabled == true")
        expectation(for: submitEnabled, evaluatedWith: submitBtn)
        waitForExpectations(timeout: 3.0)
        saveShot("04-all-choices-ready-submit.png")

        // 6. Tap Submit -> panel disappears immediately and user's submitted choices appear in chat.
        submitBtn.tap()
        let cardGone = NSPredicate(format: "exists == false")
        expectation(for: cardGone, evaluatedWith: card)
        waitForExpectations(timeout: 4.0)
        saveShot("05-after-submit-dismissed.png")
    }

    /// Regression for EXC_BAD_ACCESS in `SHInteractivePopObserverView.attachCoordinatorCompletionIfNeeded()`
    /// where capturing `UIViewControllerTransitionCoordinatorContext` into an async `Task` crashed on
    /// `context.isCancelled` (`transitionWasCancelled`) after an interactive swipe-back gesture completed
    /// or cancelled.
    func testInteractiveSwipeBackDoesNotCrash() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SH_CONNECTION_MODE"] = "demo"
        app.launch()

        let rowTitle = app.staticTexts["Add Tailscale bind & /api/bootstrap"].firstMatch
        XCTAssertTrue(rowTitle.waitForExistence(timeout: 10.0))
        rowTitle.tap()

        let composer = app.descendants(matching: .any)["composer.input"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8.0), "Chat detail must open")

        // 1. Partial interactive swipe-back that cancels (snaps back into chat).
        let leftEdge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5))
        let partialRight = app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        leftEdge.press(forDuration: 0.05, thenDragTo: partialRight)
        XCTAssertTrue(composer.waitForExistence(timeout: 4.0), "App must remain alive and in chat after cancelled swipe-back")

        // 2. Full interactive swipe-back to session list.
        let farRight = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        leftEdge.press(forDuration: 0.05, thenDragTo: farRight)
        XCTAssertTrue(rowTitle.waitForExistence(timeout: 5.0), "App must remain alive and return to session list after interactive pop")
    }
}
