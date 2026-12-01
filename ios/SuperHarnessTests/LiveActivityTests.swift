import Foundation
import XCTest
@testable import SuperHarness

@MainActor
final class LiveActivityTests: XCTestCase {
    func testContentStateDecodesExactHostAPNsJSONPayload() throws {
        // Exact JSON structure sent by `src/main/services/liveActivitySync.ts` via `push-relay`.
        let json = """
        {
          "phase": "attention",
          "workingCount": 2,
          "attentionCount": 1,
          "startedAtEpoch": 1733000000,
          "items": [
            {
              "id": "antigravity:q-1",
              "title": "Live Activities Design",
              "harness": "antigravity",
              "needsAttention": true,
              "detail": "Allow running git push?",
              "startedAtEpoch": 1733000042
            },
            {
              "id": "claude:w-1",
              "title": "Fix widget layout",
              "harness": "claude",
              "needsAttention": false,
              "detail": "Running xcodebuild test",
              "startedAtEpoch": 1733000000
            }
          ],
          "deepLinkSessionId": "antigravity:q-1",
          "completedCount": 0
        }
        """

        // ActivityKit uses Swift's default JSONDecoder(). Verify Unix epoch timestamps decode accurately.
        let decoded = try JSONDecoder().decode(
            SuperHarnessActivityContentState.self,
            from: Data(json.utf8)
        )
        XCTAssertEqual(decoded.phase, .attention)
        XCTAssertEqual(decoded.workingCount, 2)
        XCTAssertEqual(decoded.attentionCount, 1)
        XCTAssertEqual(decoded.totalActiveCount, 3)
        XCTAssertEqual(decoded.extraCount, 1)
        XCTAssertEqual(decoded.startedAtDate, Date(timeIntervalSince1970: 1_733_000_000))
        XCTAssertEqual(decoded.deepLinkSessionId, "antigravity:q-1")
        XCTAssertEqual(decoded.items.count, 2)
        XCTAssertEqual(decoded.items[0].needsAttention, true)
        XCTAssertEqual(decoded.items[0].detail, "Allow running git push?")
        XCTAssertEqual(decoded.items[0].startedAtDate, Date(timeIntervalSince1970: 1_733_000_042))
        XCTAssertEqual(decoded.items[1].harness, "claude")
    }

    func testSnapshotBuilderFoldsSubagentsAndPrioritizesAttention() {
        let now = Date(timeIntervalSince1970: 1_733_000_100)
        let parent = UnifiedSession(
            id: "antigravity:parent",
            harness: .antigravity,
            title: "Build Live Activities",
            preview: "",
            cwd: "/tmp/repo",
            status: .running,
            updatedAt: 1_733_000_080_000
        )
        let child = UnifiedSession(
            id: "antigravity:sub-1",
            harness: .antigravity,
            title: "Subagent researcher",
            preview: "",
            cwd: "/tmp/repo",
            status: .running,
            updatedAt: 1_733_000_090_000,
            isSubagent: true,
            parentSessionId: parent.id
        )
        let asking = UnifiedSession(
            id: "claude:ask-1",
            harness: .claudeTmux,
            title: "Deploy push relay",
            preview: "",
            cwd: "/tmp/repo",
            status: .running,
            updatedAt: 1_733_000_085_000
        )
        let waitingTranscript = SessionTranscriptResult(
            sessionId: asking.id,
            messages: [
                UnifiedMessage(
                    id: "m-1",
                    role: .assistant,
                    timestamp: 1_733_000_085_000,
                    blocks: [
                        .question(
                            questions: [QuestionItem(question: "Deploy worker now?", options: ["Yes", "No"])],
                            answered: false
                        )
                    ]
                )
            ],
            totalCount: 1,
            hasMore: false
        )

        let res = LiveActivitySnapshotBuilder.build(
            sessions: [parent, child, asking],
            workingSessionIds: [parent.id, child.id, asking.id],
            transcriptsBySessionId: [asking.id: waitingTranscript],
            now: now
        )

        XCTAssertTrue(res.isActive)
        XCTAssertEqual(res.state.phase, .attention)
        XCTAssertEqual(res.state.attentionCount, 1)
        XCTAssertEqual(res.state.workingCount, 1)
        XCTAssertEqual(res.state.items.count, 2)
        XCTAssertEqual(res.state.items[0].id, asking.id)
        XCTAssertTrue(res.state.items[0].needsAttention)
        XCTAssertEqual(res.state.items[0].detail, "Deploy worker now?")
        XCTAssertEqual(res.state.items[1].id, parent.id)
        XCTAssertFalse(res.state.items[1].needsAttention)
        XCTAssertEqual(res.state.deepLinkSessionId, asking.id)

        // When no sessions need attention and two top-level agents work, deep link goes to list.
        let secondWorker = UnifiedSession(
            id: "codex:w-2",
            harness: .codex,
            title: "Run tests",
            preview: "",
            cwd: "/tmp/repo",
            status: .running,
            updatedAt: 1_733_000_095_000
        )
        let workingOnly = LiveActivitySnapshotBuilder.build(
            sessions: [parent, child, secondWorker],
            workingSessionIds: [parent.id, child.id, secondWorker.id],
            now: now
        )
        XCTAssertEqual(workingOnly.state.phase, .working)
        XCTAssertEqual(workingOnly.state.workingCount, 2)
        XCTAssertEqual(workingOnly.state.attentionCount, 0)
        XCTAssertNil(workingOnly.state.deepLinkSessionId)
    }

    func testDeepLinkRoundTripAndLegacyPath() throws {
        let sessionURL = SuperHarnessDeepLink.url(sessionId: "claude:abc-123:sub")
        XCTAssertEqual(SuperHarnessDeepLink.parse(sessionURL), .session("claude:abc-123:sub"))

        let listURL = SuperHarnessDeepLink.url(sessionId: nil)
        XCTAssertEqual(SuperHarnessDeepLink.parse(listURL), .sessions)

        let pathURL = try XCTUnwrap(URL(string: "superharness://session/codex:xyz"))
        XCTAssertEqual(SuperHarnessDeepLink.parse(pathURL), .session("codex:xyz"))

        let pairURL = try XCTUnwrap(URL(string: "superharness://pair?v=1&code=123456"))
        XCTAssertNil(SuperHarnessDeepLink.parse(pairURL))
    }

    func testLiveActivitiesEnabledDefaultsTrueAndPersists() async {
        let suiteName = "LiveActivityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let first = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        XCTAssertTrue(first.liveActivitiesEnabled)

        first.setLiveActivitiesEnabled(false)
        XCTAssertFalse(first.liveActivitiesEnabled)

        let second = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        XCTAssertFalse(second.liveActivitiesEnabled)

        second.setLiveActivitiesEnabled(true)
        let third = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        XCTAssertTrue(third.liveActivitiesEnabled)
    }
}
