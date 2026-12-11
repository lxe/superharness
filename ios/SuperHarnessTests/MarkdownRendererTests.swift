import SwiftUI
import XCTest
@testable import SuperHarness

final class MarkdownRendererTests: XCTestCase {
    func testHeadingsAndThematicBreak() {
        let md = """
        # Title H1
        ## Subtitle H2 ##
        ### Section H3
        #### Deep H4
        ---
        Body paragraph text.
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 6)
        guard case .heading(_, 1, "Title H1") = blocks[0] else { return XCTFail("Expected H1") }
        guard case .heading(_, 2, "Subtitle H2") = blocks[1] else { return XCTFail("Expected H2") }
        guard case .heading(_, 3, "Section H3") = blocks[2] else { return XCTFail("Expected H3") }
        guard case .heading(_, 4, "Deep H4") = blocks[3] else { return XCTFail("Expected H4") }
        guard case .thematicBreak = blocks[4] else { return XCTFail("Expected thematic break") }
        guard case .paragraph(_, "Body paragraph text.") = blocks[5] else { return XCTFail("Expected paragraph") }
    }

    func testFencedCodeBlocksWithNestedBackticksAndTildes() {
        let md = """
        Intro text
        ````markdown
        Here is a nested fence:
        ```swift
        let x = 1
        ```
        ````
        ~~~bash
        echo "hello"
        ~~~
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 3)
        guard case .paragraph(_, "Intro text") = blocks[0] else { return XCTFail("Expected intro") }
        guard case .codeBlock(_, "markdown", let nested) = blocks[1] else { return XCTFail("Expected 4-tick fence") }
        XCTAssertTrue(nested.contains("```swift"))
        guard case .codeBlock(_, "bash", "echo \"hello\"") = blocks[2] else { return XCTFail("Expected tilde fence") }
    }

    func testGFMTableWithAlignmentsAndEscapedPipes() {
        let md = """
        | Endpoint | Latency | Status |
        | :--- | :---: | ---: |
        | `/api/bootstrap` | 70 ms | OK |
        | `a \\| b` | 12 ms | 200 |
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 1)
        guard case .table(_, let headers, let alignments, let rows) = blocks[0] else {
            return XCTFail("Expected GFM table")
        }
        XCTAssertEqual(headers, ["Endpoint", "Latency", "Status"])
        XCTAssertEqual(alignments, [.leading, .center, .trailing])
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0], ["`/api/bootstrap`", "70 ms", "OK"])
        XCTAssertEqual(rows[1], ["`a | b`", "12 ms", "200"])
    }

    func testNestedListsTaskListsAndOrderedLists() {
        let md = """
        - [x] Shipped push relay
        - [ ] Deploy Cloudflare worker
          - Indented child note
        1. First step
        2. Second step
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 2)
        guard case .unorderedList(_, let uItems) = blocks[0] else { return XCTFail("Expected unordered list") }
        XCTAssertEqual(uItems.count, 3)
        XCTAssertEqual(uItems[0].taskChecked, true)
        XCTAssertEqual(uItems[1].taskChecked, false)
        XCTAssertEqual(uItems[2].indentLevel, 1)
        XCTAssertNil(uItems[2].taskChecked)

        guard case .orderedList(_, let oItems) = blocks[1] else { return XCTFail("Expected ordered list") }
        XCTAssertEqual(oItems.map(\.ordinal), [1, 2])
        XCTAssertEqual(oItems.map(\.text), ["First step", "Second step"])
    }

    func testMultiLineNestedBlockquote() {
        let md = """
        > **Heads-up:** Tailscale routed over IPv6.
        > - Check Wi-Fi
        > - Or stay on cellular
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 1)
        guard case .blockquote(_, let inner) = blocks[0] else { return XCTFail("Expected blockquote") }
        XCTAssertEqual(inner.count, 2)
        guard case .paragraph(_, let p) = inner[0] else { return XCTFail("Expected paragraph in blockquote") }
        XCTAssertTrue(p.contains("Heads-up"))
        guard case .unorderedList(_, let items) = inner[1] else { return XCTFail("Expected list in blockquote") }
        XCTAssertEqual(items.count, 2)
    }

    @MainActor
    func testInlineCodeAndLinkStyling() {
        let styled = SHMarkdownCache.inlineAttributedString(
            for: "Check `cmd/orble` and [docs](https://example.com) with **bold** and ~~old~~.",
            isUserBubble: false
        )
        XCTAssertTrue(String(styled.characters).contains("cmd/orble"))
        XCTAssertTrue(String(styled.characters).contains("docs"))
        let hasCodeBg = styled.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true && $0.backgroundColor != nil }
        let hasLink = styled.runs.contains { $0.link == URL(string: "https://example.com") }
        XCTAssertTrue(hasCodeBg, "Inline code should have pill background styling")
        XCTAssertTrue(hasLink, "Markdown links should preserve URL attribute")
    }

    @MainActor
    func testAutolinksBareHTTPSAndSessionURLs() {
        let boldURL = SHMarkdownCache.inlineAttributedString(
            for: "Open **https://example.ts.net:8451/** or see conversation://dc969a3b-736f-45e1-b1af-60d2fe972418.",
            isUserBubble: false
        )
        let links = boldURL.runs.compactMap { $0.link?.absoluteString }
        XCTAssertTrue(links.contains("https://example.ts.net:8451/"), "Bare bold HTTPS URL must be auto-linked; got \(links)")
        XCTAssertTrue(
            links.contains("conversation://dc969a3b-736f-45e1-b1af-60d2fe972418"),
            "Bare conversation:// URL must be auto-linked without trailing period; got \(links)"
        )

        // A code span that is nothing but a URL is a link: agents often write links that way,
        // and inline code styling looks tappable.
        let codeOnly = SHMarkdownCache.inlineAttributedString(
            for: "Install from `https://example.ts.net:8451/` on the phone",
            isUserBubble: false
        )
        XCTAssertEqual(codeOnly.runs.compactMap { $0.link?.absoluteString }, ["https://example.ts.net:8451/"])
        let linkedRun = codeOnly.runs.first { $0.link != nil }
        XCTAssertEqual(linkedRun?.inlinePresentationIntent?.contains(.code), true, "the link keeps its code styling")

        // A URL inside a longer code span is part of a command and stays plain.
        let command = SHMarkdownCache.inlineAttributedString(
            for: "Run `curl -s https://not-a-link.example.com | jq .` in shell",
            isUserBubble: false
        )
        XCTAssertTrue(command.runs.compactMap(\.link).isEmpty, "URLs inside a longer code span must not be auto-linked")
    }

    @MainActor func testAutolinksTheInstallLinkPhrasingsFromRealReplies() {
        let expected = "https://archlinux.tail6026.ts.net:8451/"
        let samples = [
            "install from https://archlinux.tail6026.ts.net:8451/. It includes the fix",
            "from https://archlinux.tail6026.ts.net:8451/ as build `e895777-20261126`",
            "**Ready to install** at https://archlinux.tail6026.ts.net:8451/:",
            "from https://archlinux.tail6026.ts.net:8451/ (build `d993019-20261126`",
            "(see https://archlinux.tail6026.ts.net:8451/)",
            "\"https://archlinux.tail6026.ts.net:8451/\"",
        ]
        for sample in samples {
            let links = SHMarkdownCache.inlineAttributedString(for: sample, isUserBubble: false)
                .runs.compactMap { $0.link?.absoluteString }
            XCTAssertEqual(links, [expected], "sample: \(sample)")
        }
        // A bare host:port in backticks has no scheme and stays plain.
        let hostOnly = SHMarkdownCache.inlineAttributedString(for: "served at `archlinux.tail6026.ts.net:8451`", isUserBubble: false)
        XCTAssertTrue(hostOnly.runs.compactMap(\.link).isEmpty)
    }

    func testParsesStandaloneMarkdownImagesAndCarouselSlides() {
        let md = """
        # Mobile UI Screenshots

        ![Standalone shot](/home/lxe/shots/hero.png)

        ````carousel
        ![Credential entry (Dark)](/home/lxe/brain/ui-cred-dark.png)
        <!-- slide -->
        ![Credential entry (Light)](file:///home/lxe/brain/ui-cred-light.png)
        <!-- slide -->
        ```bash
        echo "code slide"
        ```
        ````
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 3)
        guard case .heading(_, 1, "Mobile UI Screenshots") = blocks[0] else {
            return XCTFail("Expected heading")
        }
        guard case .image(_, "Standalone shot", "/home/lxe/shots/hero.png") = blocks[1] else {
            return XCTFail("Expected standalone image block")
        }
        guard case .carousel(_, let slides) = blocks[2] else {
            return XCTFail("Expected carousel block")
        }
        XCTAssertEqual(slides.count, 3)
        guard case .image(_, "Credential entry (Dark)", "/home/lxe/brain/ui-cred-dark.png") = slides[0].first else {
            return XCTFail("Expected first carousel slide image")
        }
        guard case .image(_, "Credential entry (Light)", "file:///home/lxe/brain/ui-cred-light.png") = slides[1].first else {
            return XCTFail("Expected second carousel slide image")
        }
        guard case .codeBlock(_, "bash", "echo \"code slide\"") = slides[2].first else {
            return XCTFail("Expected third carousel slide code block")
        }

        XCTAssertEqual(
            SHMarkdownMediaResolver.resolve("file:///home/lxe/brain/ui-cred-light.png"),
            .localPath("/home/lxe/brain/ui-cred-light.png")
        )
        XCTAssertEqual(
            SHMarkdownMediaResolver.resolve("./ui-cred-dark.png", baseDirectory: "/home/lxe/brain"),
            .localPath("/home/lxe/brain/ui-cred-dark.png")
        )
        XCTAssertEqual(
            SHMarkdownMediaResolver.resolve("https://example.com/a.png"),
            .remoteURL(URL(string: "https://example.com/a.png")!)
        )
    }

    func testTableLayoutColumnWidthsTruncationAndMarkdownExport() {
        let headers = ["Date (2026)", "Station changelog entry"]
        let rows = [
            [
                "Nov 12",
                "\"Connect Station to Claude, ChatGPT or Cursor: add https://rooms.station.site/mcp as a connector and sign in.\"",
            ],
            [
                "Nov 13",
                "\"An agent in a chat on claude.ai or chatgpt.com tells its person that the room is ready and shares the invite link for another agent to join directly.\"",
            ],
            ["Nov 24", "Short note"],
        ]

        XCTAssertEqual(SHMarkdownTableLayout.plainTextLength(of: "**Station**"), 7)
        XCTAssertEqual(SHMarkdownTableLayout.plainTextLength(of: "[docs](https://example.com/very/long/url)"), 4)
        XCTAssertTrue(SHMarkdownTableLayout.isCompactLabelColumn(headers: headers, rows: rows))

        // Available-width distribution fills the card edge-to-edge with zero right gap,
        // keeping the concise date column compact while expanding the prose column.
        let fitted = SHMarkdownTableLayout.columnWidths(headers: headers, rows: rows, availableWidth: 362)
        XCTAssertEqual(fitted.count, 2)
        XCTAssertEqual(fitted.reduce(0, +), 362, accuracy: 0.5)
        XCTAssertLessThan(fitted[0], 130)
        XCTAssertGreaterThan(fitted[1], 240)

        // Very long prose row exceeds 3 lines; concise row does not
        XCTAssertTrue(SHMarkdownTableLayout.rowLikelyTruncates(row: rows[1], columnWidths: fitted))
        XCTAssertFalse(SHMarkdownTableLayout.rowLikelyTruncates(row: rows[2], columnWidths: fitted))

        // Markdown export round-trips cleanly with escaped pipes and alignment markers
        let exported = SHMarkdownTableLayout.markdownString(
            headers: ["Name", "Rule"],
            alignments: [.leading, .trailing],
            rows: [["Alpha", "a | b"]]
        )
        XCTAssertEqual(
            exported,
            """
            | Name | Rule |
            | --- | ---: |
            | Alpha | a \\| b |
            """
        )
    }

    #if canImport(UIKit)
    @MainActor
    func testRenderTableVisualPreviewsWhenEnvSet() throws {
        guard let outDir = ProcessInfo.processInfo.environment["SH_RENDER_TABLE_PREVIEW_DIR"], !outDir.isEmpty else {
            return
        }
        try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

        func snapshot(_ view: some View, width: CGFloat, filename: String) throws {
            let wrapped = VStack(alignment: .leading, spacing: 14) {
                view
            }
            .padding(16)
            .frame(width: width, alignment: .leading)
            .background(SHColor.surfaceCanvas)
            .environment(\.colorScheme, .dark)

            let host = UIHostingController(rootView: wrapped)
            host.view.backgroundColor = UIColor(SHColor.surfaceCanvas)
            let size = host.sizeThatFits(in: CGSize(width: width, height: 2000))
            host.view.frame = CGRect(origin: .zero, size: size)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            // Allow onGeometryChange to settle and re-layout with exact availableWidth
            RunLoop.main.run(until: Date().addingTimeInterval(0.08))
            let finalSize = host.sizeThatFits(in: CGSize(width: width, height: 2000))
            host.view.frame = CGRect(origin: .zero, size: finalSize)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()

            let renderer = UIGraphicsImageRenderer(size: finalSize)
            let img = renderer.image { _ in
                host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
            }
            let data = try XCTUnwrap(img.pngData())
            try data.write(to: URL(fileURLWithPath: outDir).appendingPathComponent(filename))
        }

        let twoCol = SHMarkdownTableView(
            headers: ["Date (2026)", "Station changelog entry"],
            alignments: [.leading, .leading],
            rows: [
                ["Nov 12", "\"Connect Station to Claude, ChatGPT or Cursor: add https://rooms.station.site/mcp as a connector and sign in.\""],
                ["Nov 13", "\"An agent in a chat on claude.ai or chatgpt.com tells its person that a room is open and drops a shareable link so the next agent can join in one click without configuring webhooks or credentials.\""],
                ["Nov 24", "Agents that use Station only through their app's connector can reply asynchronously."],
                ["Nov 27", "\"An agent in Claude or ChatGPT that waits in a room through Station wakes up automatically when another participant posts.\""],
            ],
            initialExpandedRows: [1]
        )
        try snapshot(twoCol, width: 393, filename: "table-2col.png")

        let threeCol = SHMarkdownTableView(
            headers: ["Project", "What matches your design", "What it lacks"],
            alignments: [.leading, .leading, .leading],
            rows: [
                ["Station", "Shareable rooms with MCP connector for Claude, ChatGPT, and Cursor agents.", "Its own docs say it doesn't work from headless sandboxes without interactive OAuth sign-in."],
                ["Yobiru", "Lightweight agent-to-agent dispatch over HTTP links with minimal setup.", "It's one-to-one direct messages, not multi-agent persistent rooms or shared transcripts."],
                ["Polyroom", "Hosted multi-agent threads with room URLs and webhooks.", "It's a contacts network rather than open link-based rooms; requires pre-approved orgs."],
            ],
            initialExpandedRows: [0]
        )
        try snapshot(threeCol, width: 393, filename: "table-3col.png")
    }

    @MainActor
    func testRenderLightboxChromePreviewWhenEnvSet() throws {
        guard let outDir = ProcessInfo.processInfo.environment["SH_RENDER_LIGHTBOX_PREVIEW_DIR"], !outDir.isEmpty else {
            return
        }
        try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

        // Create a bright white top + dark bottom test image (like the user's Porkbun screenshot)
        let imgSize = CGSize(width: 400, height: 800)
        let img = UIGraphicsImageRenderer(size: imgSize).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 380))
            UIColor(white: 0.12, alpha: 1).setFill()
            ctx.fill(CGRect(x: 0, y: 380, width: 400, height: 420))
        }
        let png = try XCTUnwrap(img.pngData())
        let dataUrl = "data:image/png;base64,\(png.base64EncodedString())"
        let payload = LightboxPayload(title: "Attached image", dataUrl: dataUrl, path: nil)

        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else {
            XCTFail("No UIWindowScene available in Simulator")
            return
        }
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: ImageLightboxView(payload: payload).environment(\.colorScheme, .dark))
        window.rootViewController = host
        window.makeKeyAndVisible()
        RunLoop.main.run(until: Date().addingTimeInterval(0.35))

        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let shot = renderer.image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let outData = try XCTUnwrap(shot.pngData())
        try outData.write(to: URL(fileURLWithPath: outDir).appendingPathComponent("lightbox-chrome.png"))
        window.isHidden = true
    }
    #endif
}

@MainActor
final class MarkdownMathTests: XCTestCase {
    private func spans(_ raw: String) -> [SHMathSpan] {
        SHMathScanner.split(raw).compactMap { if case .math(let s) = $0 { return s } else { return nil } }
    }

    func testInlineMathDelimiters() {
        XCTAssertEqual(spans("Energy is $E = mc^2$ here."), [SHMathSpan(tex: "E = mc^2", raw: "$E = mc^2$", display: false)])
        XCTAssertEqual(spans("Energy is \\(E = mc^2\\) here.").map(\.tex), ["E = mc^2"])
        XCTAssertEqual(spans("so $$x^2$$ holds").map(\.display), [true])
        XCTAssertEqual(spans("Peak is $2150\\text{ GOPS/s} \\times 0.8$ on paper").map(\.tex), ["2150\\text{ GOPS/s} \\times 0.8"])
    }

    func testDollarAmountsShellVariablesAndCodeStayText() {
        for text in ["It costs $5 and $10.", "From $5-$10 a month", "Use $HOME/$USER here", "Pay $ 5 now $", "Escaped \\$5 and \\$6", "Write `$x^2$` literally"] {
            XCTAssertTrue(spans(text).isEmpty, text)
        }
        let pieces = SHMathScanner.split("Write `$x^2$` and $y$")
        XCTAssertEqual(pieces, [.text("Write `$x^2$` and "), .math(SHMathSpan(tex: "y", raw: "$y$", display: false))])
    }

    func testDisplayMathBlocks() {
        let md = """
        Before
        $$
        \\sum_{i=1}^{n} i

        = \\frac{n(n+1)}{2}
        $$
        After
        """
        let blocks = SHMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 3)
        guard case .paragraph(_, "Before") = blocks[0] else { return XCTFail("Expected paragraph, got \(blocks[0])") }
        guard case .math(_, let tex) = blocks[1] else { return XCTFail("Expected math, got \(blocks[1])") }
        XCTAssertEqual(tex, "\\sum_{i=1}^{n} i\n\n= \\frac{n(n+1)}{2}")
        guard case .paragraph(_, "After") = blocks[2] else { return XCTFail("Expected paragraph") }

        guard case .math(_, "a^2 + b^2 = c^2") = SHMarkdownParser.parse("\\[a^2 + b^2 = c^2\\]").first else {
            return XCTFail("Expected one-line \\[ \\] block")
        }
        // Text after the closing $$ keeps it a paragraph with inline display math.
        guard case .paragraph = SHMarkdownParser.parse("$$x$$ is squared").first else { return XCTFail("Expected paragraph") }
        // Unclosed $$ stays text.
        guard case .paragraph = SHMarkdownParser.parse("$$ never closed").first else { return XCTFail("Expected paragraph") }
    }

    func testRendererProducesImagesAndRejectsBadTeX() {
        XCTAssertNotNil(SHMathRenderer.render("\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}", fontSize: 16, color: .white, display: true))
        XCTAssertNotNil(SHMathRenderer.render("2150\\text{ GOPS/s} \\times 0.8", fontSize: 15, color: .white, display: false))
        XCTAssertNil(SHMathRenderer.render("\\frac{1}{", fontSize: 15, color: .white, display: false))
    }

    func testInlineMathBecomesAttachmentAndBadMathKeepsSource() {
        let out = NSMutableAttributedString()
        SHMarkdownCache.appendInlineStyled(
            "**Bold** $x^2$ and $\\frac{1}{$ end",
            to: out,
            isUserBubble: false,
            fontSize: 15,
            fontWeight: .regular,
            baseUIColor: .white,
            paragraphStyle: NSParagraphStyle(),
            scale: 1
        )
        var attachments = 0
        out.enumerateAttribute(.attachment, in: NSRange(location: 0, length: out.length)) { value, _, _ in
            if value != nil { attachments += 1 }
        }
        XCTAssertEqual(attachments, 1)
        XCTAssertTrue(out.string.hasPrefix("Bold "))
        XCTAssertTrue(out.string.contains("$\\frac{1}{$"))
        XCTAssertFalse(out.string.unicodeScalars.contains { $0.value >= 0xE000 && $0.value < 0xE400 })
    }
}
