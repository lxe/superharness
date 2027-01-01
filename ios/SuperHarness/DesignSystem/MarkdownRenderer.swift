import SwiftUI
#if canImport(UIKit)
import UIKit
#endif
#if canImport(WebKit)
import WebKit
#endif

// MARK: - CommonMark + GFM Block AST

public enum SHMarkdownAlignment: Sendable, Equatable {
    case leading
    case center
    case trailing

    var swiftUIAlignment: Alignment {
        switch self {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    var topAlignedSwiftUIAlignment: Alignment {
        switch self {
        case .leading: return .topLeading
        case .center: return .top
        case .trailing: return .topTrailing
        }
    }

    var textAlignment: TextAlignment {
        switch self {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

public struct SHMarkdownListItem: Sendable, Equatable, Identifiable {
    public let id: Int
    public let indentLevel: Int
    public let ordinal: Int?
    public let taskChecked: Bool?
    public let text: String

    public init(id: Int, indentLevel: Int = 0, ordinal: Int? = nil, taskChecked: Bool? = nil, text: String) {
        self.id = id
        self.indentLevel = indentLevel
        self.ordinal = ordinal
        self.taskChecked = taskChecked
        self.text = text
    }
}

public enum SHMarkdownBlock: Sendable, Equatable, Identifiable {
    case heading(id: Int, level: Int, text: String)
    case paragraph(id: Int, text: String)
    case codeBlock(id: Int, language: String, code: String)
    case image(id: Int, alt: String, source: String)
    case carousel(id: Int, slides: [[SHMarkdownBlock]])
    case blockquote(id: Int, blocks: [SHMarkdownBlock])
    case unorderedList(id: Int, items: [SHMarkdownListItem])
    case orderedList(id: Int, items: [SHMarkdownListItem])
    case table(id: Int, headers: [String], alignments: [SHMarkdownAlignment], rows: [[String]])
    case thematicBreak(id: Int)
    /// Display math (`$$…$$` or `\[…\]` on its own lines); `tex` is the LaTeX inside.
    case math(id: Int, tex: String)

    public var id: Int {
        switch self {
        case .heading(let id, _, _),
             .paragraph(let id, _),
             .codeBlock(let id, _, _),
             .image(let id, _, _),
             .carousel(let id, _),
             .blockquote(let id, _),
             .unorderedList(let id, _),
             .orderedList(let id, _),
             .table(let id, _, _, _),
             .thematicBreak(let id),
             .math(let id, _):
            return id
        }
    }
}

// MARK: - Block Parser (CommonMark + GFM Tables, Task Lists, Nested Lists, Multi-Tick Fences)

public enum SHMarkdownParser {
    public static func parse(_ source: String) -> [SHMarkdownBlock] {
        let normalized = source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        return parseLines(lines)
    }

    private static func parseLines(_ lines: [String]) -> [SHMarkdownBlock] {
        var blocks: [SHMarkdownBlock] = []
        var i = 0
        var nextId = 0

        func takeId() -> Int {
            defer { nextId += 1 }
            return nextId
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // Skip blank lines
            if trimmed.isEmpty {
                i += 1
                continue
            }

            // 1. Fenced code block (3+ backticks or 3+ tildes) — including `carousel` blocks
            if let fence = parseFenceOpen(trimmed) {
                var codeLines: [String] = []
                i += 1
                while i < lines.count {
                    let closeCandidate = lines[i].trimmingCharacters(in: .whitespaces)
                    if isFenceClose(closeCandidate, char: fence.char, minLength: fence.length) {
                        i += 1
                        break
                    }
                    codeLines.append(lines[i])
                    i += 1
                }
                let rawBody = codeLines.joined(separator: "\n")
                if fence.language.lowercased() == "carousel" {
                    let slides = splitCarouselSlides(rawBody)
                        .map { parse($0) }
                        .filter { !$0.isEmpty }
                    if !slides.isEmpty {
                        blocks.append(.carousel(id: takeId(), slides: slides))
                        continue
                    }
                }
                blocks.append(.codeBlock(id: takeId(), language: fence.language, code: rawBody))
                continue
            }

            // 1a. Display math block: $$ … $$ or \[ … \], possibly over several lines.
            if let math = SHMathScanner.displayBlock(lines, start: i) {
                blocks.append(.math(id: takeId(), tex: math.tex))
                i = math.next
                continue
            }

            // 1b. Standalone markdown image: ![alt](path-or-url)
            if let img = parseStandaloneImage(trimmed) {
                blocks.append(.image(id: takeId(), alt: img.alt, source: img.source))
                i += 1
                continue
            }

            // 2. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                blocks.append(.thematicBreak(id: takeId()))
                i += 1
                continue
            }

            // 3. ATX Heading (# through ######)
            if let heading = parseATXHeading(trimmed) {
                blocks.append(.heading(id: takeId(), level: heading.level, text: heading.text))
                i += 1
                continue
            }

            // 4. GFM Pipe Table (header row + separator row)
            if i + 1 < lines.count,
               line.contains("|"),
               let alignments = parseTableSeparator(lines[i + 1]) {
                let headers = splitTableRow(line)
                if !headers.isEmpty && headers.count == alignments.count {
                    var rows: [[String]] = []
                    i += 2
                    while i < lines.count {
                        let rowLine = lines[i]
                        let rowTrimmed = rowLine.trimmingCharacters(in: .whitespaces)
                        if rowTrimmed.isEmpty || !rowLine.contains("|") { break }
                        var cells = splitTableRow(rowLine)
                        if cells.count < headers.count {
                            cells.append(contentsOf: Array(repeating: "", count: headers.count - cells.count))
                        } else if cells.count > headers.count {
                            cells = Array(cells.prefix(headers.count))
                        }
                        rows.append(cells)
                        i += 1
                    }
                    blocks.append(.table(id: takeId(), headers: headers, alignments: alignments, rows: rows))
                    continue
                }
            }

            // 5. Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let qTrim = lines[i].trimmingCharacters(in: .whitespaces)
                    if qTrim.hasPrefix(">") {
                        var inner = String(qTrim.dropFirst())
                        if inner.hasPrefix(" ") { inner.removeFirst() }
                        quoteLines.append(inner)
                        i += 1
                    } else if qTrim.isEmpty {
                        break
                    } else {
                        break
                    }
                }
                let nested = parseLines(quoteLines)
                blocks.append(.blockquote(id: takeId(), blocks: nested))
                continue
            }

            // 6. Unordered list (-, *, +, with nesting and GFM task checkboxes)
            if parseUnorderedListLine(line) != nil {
                var items: [SHMarkdownListItem] = []
                var itemId = 0
                while i < lines.count {
                    if let parsed = parseUnorderedListLine(lines[i]) {
                        var itemText = parsed.text
                        i += 1
                        // Continuation lines indented beneath the list item
                        while i < lines.count {
                            let nextLine = lines[i]
                            let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                            if nextTrim.isEmpty || parseUnorderedListLine(nextLine) != nil || parseOrderedListLine(nextLine) != nil || parseFenceOpen(nextTrim) != nil || parseATXHeading(nextTrim) != nil || nextTrim.hasPrefix(">") || isThematicBreak(nextTrim) {
                                break
                            }
                            if leadingSpaces(nextLine) >= 2 {
                                itemText += "\n" + nextTrim
                                i += 1
                            } else {
                                break
                            }
                        }
                        items.append(SHMarkdownListItem(
                            id: itemId,
                            indentLevel: parsed.indentLevel,
                            ordinal: nil,
                            taskChecked: parsed.taskChecked,
                            text: itemText
                        ))
                        itemId += 1
                    } else {
                        break
                    }
                }
                blocks.append(.unorderedList(id: takeId(), items: items))
                continue
            }

            // 7. Ordered list (1. / 1) with nesting)
            if parseOrderedListLine(line) != nil {
                var items: [SHMarkdownListItem] = []
                var itemId = 0
                while i < lines.count {
                    if let parsed = parseOrderedListLine(lines[i]) {
                        var itemText = parsed.text
                        i += 1
                        while i < lines.count {
                            let nextLine = lines[i]
                            let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                            if nextTrim.isEmpty || parseOrderedListLine(nextLine) != nil || parseUnorderedListLine(nextLine) != nil || parseFenceOpen(nextTrim) != nil || parseATXHeading(nextTrim) != nil || nextTrim.hasPrefix(">") || isThematicBreak(nextTrim) {
                                break
                            }
                            if leadingSpaces(nextLine) >= 2 {
                                itemText += "\n" + nextTrim
                                i += 1
                            } else {
                                break
                            }
                        }
                        items.append(SHMarkdownListItem(
                            id: itemId,
                            indentLevel: parsed.indentLevel,
                            ordinal: parsed.ordinal,
                            taskChecked: nil,
                            text: itemText
                        ))
                        itemId += 1
                    } else {
                        break
                    }
                }
                blocks.append(.orderedList(id: takeId(), items: items))
                continue
            }

            // 8. Paragraph — join consecutive prose lines cleanly, preserving explicit hard breaks
            var paraLines: [String] = [line]
            i += 1
            while i < lines.count {
                let next = lines[i]
                let nextTrim = next.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty { break }
                if parseFenceOpen(nextTrim) != nil { break }
                if (nextTrim.hasPrefix("$$") || nextTrim.hasPrefix("\\[")), SHMathScanner.displayBlock(lines, start: i) != nil { break }
                if parseStandaloneImage(nextTrim) != nil { break }
                if isThematicBreak(nextTrim) { break }
                if parseATXHeading(nextTrim) != nil { break }
                if nextTrim.hasPrefix(">") { break }
                if parseUnorderedListLine(next) != nil { break }
                if parseOrderedListLine(next) != nil { break }
                if i + 1 < lines.count && next.contains("|") && parseTableSeparator(lines[i + 1]) != nil { break }
                paraLines.append(next)
                i += 1
            }
            let joined = joinParagraphLines(paraLines)
            if !joined.isEmpty {
                blocks.append(.paragraph(id: takeId(), text: joined))
            }
        }

        return blocks
    }

    // MARK: - Line Matchers

    private static func leadingSpaces(_ line: String) -> Int {
        var count = 0
        for ch in line {
            if ch == " " { count += 1 }
            else if ch == "\t" { count += 2 }
            else { break }
        }
        return count
    }

    private static func parseFenceOpen(_ trimmed: String) -> (char: Character, length: Int, language: String)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        // Backtick info string cannot contain backticks (CommonMark spec)
        if first == "`" && rest.contains("`") { return nil }
        let lang = rest.split(separator: " ").first.map(String.init) ?? ""
        return (first, count, lang)
    }

    private static func isFenceClose(_ trimmed: String, char: Character, minLength: Int) -> Bool {
        guard trimmed.count >= minLength else { return false }
        return trimmed.allSatisfy { $0 == char }
    }

    /// Splits a ````carousel` body into individual markdown slides separated by `<!-- slide -->`.
    private static func splitCarouselSlides(_ body: String) -> [String] {
        let lines = body.components(separatedBy: "\n")
        var slides: [String] = []
        var current: [String] = []
        for line in lines {
            let t = line.trimmingCharacters(in: .whitespaces).lowercased()
            if t.hasPrefix("<!--") && t.hasSuffix("-->") {
                let inner = t.dropFirst(4).dropLast(3).trimmingCharacters(in: .whitespaces)
                if inner == "slide" {
                    let joined = current.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !joined.isEmpty { slides.append(joined) }
                    current.removeAll(keepingCapacity: true)
                    continue
                }
            }
            current.append(line)
        }
        let trailing = current.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trailing.isEmpty { slides.append(trailing) }
        return slides
    }

    /// Matches a standalone markdown image line `![alt](source)` (optional angle brackets or title).
    static func parseStandaloneImage(_ trimmed: String) -> (alt: String, source: String)? {
        guard trimmed.hasPrefix("!["), trimmed.hasSuffix(")") else { return nil }
        // Find matching `](` after `![` supporting escaped `\]` inside alt text.
        var idx = trimmed.index(trimmed.startIndex, offsetBy: 2)
        var alt = ""
        var foundCloseBracket = false
        while idx < trimmed.endIndex {
            let ch = trimmed[idx]
            if ch == "\\" {
                let next = trimmed.index(after: idx)
                if next < trimmed.endIndex {
                    alt.append(trimmed[next])
                    idx = trimmed.index(after: next)
                    continue
                }
            }
            if ch == "]" {
                foundCloseBracket = true
                idx = trimmed.index(after: idx)
                break
            }
            alt.append(ch)
            idx = trimmed.index(after: idx)
        }
        guard foundCloseBracket, idx < trimmed.endIndex, trimmed[idx] == "(" else { return nil }
        let innerStart = trimmed.index(after: idx)
        let innerEnd = trimmed.index(before: trimmed.endIndex)
        guard innerStart < innerEnd else { return nil }
        var dest = String(trimmed[innerStart..<innerEnd]).trimmingCharacters(in: .whitespaces)
        if dest.hasPrefix("<"), let closeAngle = dest.firstIndex(of: ">") {
            dest = String(dest[dest.index(after: dest.startIndex)..<closeAngle])
        } else if let quoteIdx = dest.firstIndex(where: { $0 == "\"" || $0 == "'" }) {
            dest = String(dest[..<quoteIdx]).trimmingCharacters(in: .whitespaces)
        }
        guard !dest.isEmpty, !dest.contains("\n") else { return nil }
        return (alt.trimmingCharacters(in: .whitespaces), dest)
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let compact = trimmed.filter { !$0.isWhitespace }
        guard compact.count >= 3, let first = compact.first, first == "-" || first == "*" || first == "_" else {
            return false
        }
        return compact.allSatisfy { $0 == first }
    }

    private static func parseATXHeading(_ trimmed: String) -> (level: Int, text: String)? {
        var level = 0
        for ch in trimmed {
            if ch == "#" { level += 1 } else { break }
        }
        guard (1...6).contains(level) else { return nil }
        let afterHashes = trimmed.dropFirst(level)
        guard afterHashes.isEmpty || afterHashes.first == " " || afterHashes.first == "\t" else { return nil }
        var title = String(afterHashes).trimmingCharacters(in: .whitespaces)
        // Strip optional closing ### sequence per CommonMark
        while title.hasSuffix("#") {
            let without = title.dropLast()
            if without.isEmpty || without.last == " " || without.last == "#" {
                title = String(without).trimmingCharacters(in: .whitespaces)
            } else {
                break
            }
        }
        return (level, title)
    }

    private static func parseUnorderedListLine(_ line: String) -> (indentLevel: Int, taskChecked: Bool?, text: String)? {
        let spaces = leadingSpaces(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= 2 else { return nil }
        let marker = trimmed.first!
        guard marker == "-" || marker == "*" || marker == "+" else { return nil }
        let secondIdx = trimmed.index(after: trimmed.startIndex)
        guard trimmed[secondIdx] == " " || trimmed[secondIdx] == "\t" else { return nil }
        var body = String(trimmed[trimmed.index(after: secondIdx)...]).trimmingCharacters(in: .whitespaces)
        var taskChecked: Bool? = nil
        if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
            taskChecked = true
            body = String(body.dropFirst(4))
        } else if body.hasPrefix("[ ] ") {
            taskChecked = false
            body = String(body.dropFirst(4))
        }
        return (min(4, spaces / 2), taskChecked, body)
    }

    private static func parseOrderedListLine(_ line: String) -> (indentLevel: Int, ordinal: Int, text: String)? {
        let spaces = leadingSpaces(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        var digits = ""
        var idx = trimmed.startIndex
        while idx < trimmed.endIndex && trimmed[idx].isNumber && digits.count < 9 {
            digits.append(trimmed[idx])
            idx = trimmed.index(after: idx)
        }
        guard !digits.isEmpty, let num = Int(digits), idx < trimmed.endIndex else { return nil }
        let delim = trimmed[idx]
        guard delim == "." || delim == ")" else { return nil }
        let afterDelim = trimmed.index(after: idx)
        guard afterDelim < trimmed.endIndex, trimmed[afterDelim] == " " || trimmed[afterDelim] == "\t" else {
            return nil
        }
        let body = String(trimmed[trimmed.index(after: afterDelim)...]).trimmingCharacters(in: .whitespaces)
        return (min(4, spaces / 2), num, body)
    }

    private static func parseTableSeparator(_ line: String) -> [SHMarkdownAlignment]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") && trimmed.contains("-") else { return nil }
        let cells = splitTableRow(trimmed)
        guard !cells.isEmpty else { return nil }
        var alignments: [SHMarkdownAlignment] = []
        for rawCell in cells {
            let cell = rawCell.trimmingCharacters(in: .whitespaces)
            guard !cell.isEmpty else { return nil }
            let leftColon = cell.hasPrefix(":")
            let rightColon = cell.hasSuffix(":")
            var core = cell
            if leftColon { core.removeFirst() }
            if rightColon && !core.isEmpty { core.removeLast() }
            guard core.count >= 1 && core.allSatisfy({ $0 == "-" }) else { return nil }
            if leftColon && rightColon {
                alignments.append(.center)
            } else if rightColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") { trimmed.removeLast() }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in trimmed {
            if escaped {
                current.append(ch)
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func joinParagraphLines(_ lines: [String]) -> String {
        guard lines.count > 1 else {
            return lines.first?.trimmingCharacters(in: .whitespaces) ?? ""
        }
        var out = ""
        for (idx, raw) in lines.enumerated() {
            let hasHardBreak = raw.hasSuffix("  ") || raw.hasSuffix("\\")
            var piece = raw.trimmingCharacters(in: .whitespaces)
            if raw.hasSuffix("\\") && piece.hasSuffix("\\") {
                piece.removeLast()
            }
            out += piece
            if idx < lines.count - 1 {
                out += hasHardBreak ? "\n" : "\n"
            }
        }
        return out
    }
}

// MARK: - Inline Styling & LRU Cache

private final class MarkdownBlockBox: NSObject {
    let value: [SHMarkdownBlock]
    init(_ value: [SHMarkdownBlock]) { self.value = value }
}

private final class StyledAttributedBox: NSObject {
    let value: AttributedString
    init(_ value: AttributedString) { self.value = value }
}

@MainActor
public enum SHMarkdownCache {
    private static let astCache: NSCache<NSString, MarkdownBlockBox> = {
        let c = NSCache<NSString, MarkdownBlockBox>()
        c.countLimit = 500
        return c
    }()

    private static let inlineCache: NSCache<NSString, StyledAttributedBox> = {
        let c = NSCache<NSString, StyledAttributedBox>()
        c.countLimit = 800
        return c
    }()

    private static let markdownSpecialChars = CharacterSet(charactersIn: "*_`[~\\:")

    #if canImport(UIKit)
    private static let nsAttrCache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.countLimit = 600
        return c
    }()

    private static let sizeCache: NSCache<NSString, NSValue> = {
        let c = NSCache<NSString, NSValue>()
        c.countLimit = 1200
        return c
    }()

    private static let uiCodeColor = UIColor(Color(hex: 0x93C5FD))
    private static let uiCodeBg = UIColor(SHColor.surfaceBubble.opacity(0.92))
    private static let uiPrimaryColor = UIColor(SHColor.inkPrimary)
    private static let uiSecondaryColor = UIColor(SHColor.inkSecondary)
    private static let uiMutedColor = UIColor(SHColor.inkMuted)
    private static let uiLinkColor = UIColor(SHColor.brandAntigravity)

    static func cachedSize(forKey key: String) -> CGSize? {
        sizeCache.object(forKey: key as NSString)?.cgSizeValue
    }

    static func storeCachedSize(_ size: CGSize, forKey key: String) {
        sizeCache.setObject(NSValue(cgSize: size), forKey: key as NSString)
    }

    static func cachedNSAttributedString(forKey key: String) -> NSAttributedString? {
        nsAttrCache.object(forKey: key as NSString)
    }

    static func storeNSAttributedString(_ attr: NSAttributedString, forKey key: String) {
        nsAttrCache.setObject(attr, forKey: key as NSString)
    }

    static func appendInlineStyled(
        _ raw: String,
        to out: NSMutableAttributedString,
        isUserBubble: Bool,
        fontSize: CGFloat,
        fontWeight: UIFont.Weight,
        baseUIColor: UIColor,
        paragraphStyle: NSParagraphStyle,
        scale: CGFloat,
        allowMath: Bool = true
    ) {
        let baseFont = UIFont.systemFont(ofSize: fontSize, weight: fontWeight)

        // LaTeX math: swap each span for a private-use placeholder, style the rest as Markdown,
        // then put the rendered math back in as baseline-aligned images.
        let pieces = allowMath ? SHMathScanner.split(raw) : [.text(raw)]
        if pieces.count > 1 || pieces.first.map({ if case .math = $0 { return true } else { return false } }) == true {
            var masked = ""
            var spans: [SHMathSpan] = []
            for piece in pieces {
                switch piece {
                case .text(let t):
                    masked += t
                case .math(let span):
                    if spans.count < SHMathScanner.maxSpans,
                       let scalar = Unicode.Scalar(SHMathScanner.placeholderBase + UInt32(spans.count)) {
                        masked.unicodeScalars.append(scalar)
                        spans.append(span)
                    } else {
                        masked += span.raw
                    }
                }
            }
            let styled = NSMutableAttributedString()
            appendInlineStyled(
                masked,
                to: styled,
                isUserBubble: isUserBubble,
                fontSize: fontSize,
                fontWeight: fontWeight,
                baseUIColor: baseUIColor,
                paragraphStyle: paragraphStyle,
                scale: scale,
                allowMath: false
            )
            let ns = styled.string as NSString
            var idx = ns.length - 1
            while idx >= 0 {
                let unit = UInt32(ns.character(at: idx))
                if unit >= SHMathScanner.placeholderBase, unit < SHMathScanner.placeholderBase + UInt32(spans.count) {
                    let span = spans[Int(unit - SHMathScanner.placeholderBase)]
                    let attrs = styled.attributes(at: idx, effectiveRange: nil)
                    let font = (attrs[.font] as? UIFont) ?? baseFont
                    let color = (attrs[.foregroundColor] as? UIColor) ?? baseUIColor
                    let replacement = SHMathRenderer.attachmentString(for: span, font: font, color: color, attributes: attrs)
                    styled.replaceCharacters(in: NSRange(location: idx, length: 1), with: replacement)
                }
                idx -= 1
            }
            out.append(styled)
            return
        }

        // Fast path: plain text with no markdown or URL punctuation skips AttributedString(markdown:).
        if raw.rangeOfCharacter(from: markdownSpecialChars) == nil {
            out.append(NSAttributedString(string: raw, attributes: [
                .font: baseFont,
                .foregroundColor: baseUIColor,
                .paragraphStyle: paragraphStyle,
            ]))
            return
        }

        let attr = inlineAttributedString(for: raw, isUserBubble: isUserBubble, scale: scale)
        let codeFont = UIFont.monospacedSystemFont(ofSize: 13.5 * scale, weight: .regular)
        for run in attr.runs {
            let chunk = String(attr[run.range].characters)
            var attrs: [NSAttributedString.Key: Any] = [
                .font: baseFont,
                .foregroundColor: baseUIColor,
                .paragraphStyle: paragraphStyle,
            ]
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    attrs[.font] = codeFont
                    attrs[.foregroundColor] = uiCodeColor
                    attrs[.backgroundColor] = uiCodeBg
                } else {
                    var traits: UIFontDescriptor.SymbolicTraits = []
                    if intent.contains(.stronglyEmphasized) {
                        traits.insert(.traitBold)
                        attrs[.foregroundColor] = uiPrimaryColor
                    }
                    if intent.contains(.emphasized) {
                        traits.insert(.traitItalic)
                    }
                    if !traits.isEmpty, let desc = baseFont.fontDescriptor.withSymbolicTraits(traits) {
                        attrs[.font] = UIFont(descriptor: desc, size: fontSize)
                    }
                    if intent.contains(.strikethrough) {
                        attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                        attrs[.foregroundColor] = uiMutedColor
                    }
                }
            }
            if let url = run.link {
                attrs[.link] = url
                attrs[.foregroundColor] = uiLinkColor
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            out.append(NSAttributedString(string: chunk, attributes: attrs))
        }
    }

    static func proseAttributedString(
        blocks: [SHMarkdownBlock],
        cacheKey: String,
        isUserBubble: Bool,
        scale: CGFloat,
        blockGap: CGFloat,
        listItemGap: CGFloat,
        lineSpacing: CGFloat
    ) -> NSAttributedString {
        if let hit = cachedNSAttributedString(forKey: cacheKey) { return hit }

        let out = NSMutableAttributedString()
        let bodyColor = isUserBubble ? uiPrimaryColor : uiSecondaryColor
        let bodySize = 15 * scale
        let bulletFont = UIFont.systemFont(ofSize: 15 * scale, weight: .semibold)
        let ordinalFont = UIFont.monospacedSystemFont(ofSize: 14 * scale, weight: .medium)

        func headingSize(_ level: Int) -> CGFloat {
            switch level {
            case 1: return 18 * scale
            case 2: return 16.5 * scale
            case 3: return 15 * scale
            case 4: return 14.5 * scale
            default: return 14 * scale
            }
        }

        func headingWeight(_ level: Int) -> UIFont.Weight {
            switch level {
            case 1: return .bold
            case 2, 3, 4: return .semibold
            default: return .medium
            }
        }

        for (blockIdx, block) in blocks.enumerated() {
            let isFirstBlock = blockIdx == 0
            let isLastBlock = blockIdx == blocks.count - 1
            if !isFirstBlock {
                out.append(NSAttributedString(string: "\n"))
            }

            switch block {
            case .heading(_, let level, let content):
                let p = NSMutableParagraphStyle()
                p.lineSpacing = 2
                p.lineBreakMode = .byWordWrapping
                p.paragraphSpacingBefore = isFirstBlock ? 0 : (level <= 2 ? 6 : 3)
                p.paragraphSpacing = isLastBlock ? 0 : blockGap
                appendInlineStyled(
                    content,
                    to: out,
                    isUserBubble: isUserBubble,
                    fontSize: headingSize(level),
                    fontWeight: headingWeight(level),
                    baseUIColor: uiPrimaryColor,
                    paragraphStyle: p,
                    scale: scale
                )

            case .paragraph(_, let content):
                let p = NSMutableParagraphStyle()
                p.lineSpacing = lineSpacing
                p.lineBreakMode = .byWordWrapping
                p.paragraphSpacing = isLastBlock ? 0 : blockGap
                appendInlineStyled(
                    content,
                    to: out,
                    isUserBubble: isUserBubble,
                    fontSize: bodySize,
                    fontWeight: .regular,
                    baseUIColor: bodyColor,
                    paragraphStyle: p,
                    scale: scale
                )

            case .unorderedList(_, let items):
                for (itemIdx, item) in items.enumerated() {
                    if itemIdx > 0 { out.append(NSAttributedString(string: "\n")) }
                    let isLastItem = itemIdx == items.count - 1
                    let indent = CGFloat(item.indentLevel) * 16
                    let bulletTab: CGFloat = indent + 17
                    let p = NSMutableParagraphStyle()
                    p.lineSpacing = lineSpacing
                    p.lineBreakMode = .byWordWrapping
                    p.firstLineHeadIndent = indent
                    p.headIndent = bulletTab
                    p.tabStops = [NSTextTab(textAlignment: .left, location: bulletTab)]
                    p.paragraphSpacing = (isLastBlock && isLastItem) ? 0 : (isLastItem ? blockGap : listItemGap)
                    let bullet = item.indentLevel % 2 == 0 ? "•\t" : "◦\t"
                    out.append(NSAttributedString(string: bullet, attributes: [
                        .font: bulletFont,
                        .foregroundColor: uiMutedColor,
                        .paragraphStyle: p,
                    ]))
                    appendInlineStyled(
                        item.text,
                        to: out,
                        isUserBubble: isUserBubble,
                        fontSize: bodySize,
                        fontWeight: .regular,
                        baseUIColor: bodyColor,
                        paragraphStyle: p,
                        scale: scale
                    )
                }

            case .orderedList(_, let items):
                for (itemIdx, item) in items.enumerated() {
                    if itemIdx > 0 { out.append(NSAttributedString(string: "\n")) }
                    let isLastItem = itemIdx == items.count - 1
                    let indent = CGFloat(item.indentLevel) * 16
                    let numTab: CGFloat = indent + max(24 * scale, 24)
                    let p = NSMutableParagraphStyle()
                    p.lineSpacing = lineSpacing
                    p.lineBreakMode = .byWordWrapping
                    p.firstLineHeadIndent = indent
                    p.headIndent = numTab
                    p.tabStops = [NSTextTab(textAlignment: .left, location: numTab)]
                    p.paragraphSpacing = (isLastBlock && isLastItem) ? 0 : (isLastItem ? blockGap : listItemGap)
                    out.append(NSAttributedString(string: "\(item.ordinal ?? 1).\t", attributes: [
                        .font: ordinalFont,
                        .foregroundColor: uiMutedColor,
                        .paragraphStyle: p,
                    ]))
                    appendInlineStyled(
                        item.text,
                        to: out,
                        isUserBubble: isUserBubble,
                        fontSize: bodySize,
                        fontWeight: .regular,
                        baseUIColor: bodyColor,
                        paragraphStyle: p,
                        scale: scale
                    )
                }

            default:
                break
            }
        }

        let final = NSAttributedString(attributedString: out)
        storeNSAttributedString(final, forKey: cacheKey)
        return final
    }
    #endif

    public static func blocks(for source: String) -> [SHMarkdownBlock] {
        let key = source as NSString
        if let hit = astCache.object(forKey: key) { return hit.value }
        let parsed = SHMarkdownParser.parse(source)
        astCache.setObject(MarkdownBlockBox(parsed), forKey: key)
        return parsed
    }

    public static func storeBlocks(_ blocks: [SHMarkdownBlock], for source: String) {
        let key = source as NSString
        if astCache.object(forKey: key) == nil {
            astCache.setObject(MarkdownBlockBox(blocks), forKey: key)
        }
    }

    public static func inlineAttributedString(for raw: String, isUserBubble: Bool, scale: CGFloat = 1) -> AttributedString {
        // The inline-code font size is baked into the styled string, so the scale is part of the key.
        let cacheKey = "\(isUserBubble ? "u" : "a")\(Int((scale * 100).rounded()))|\(raw)" as NSString
        if let hit = inlineCache.object(forKey: cacheKey) { return hit.value }

        if raw.rangeOfCharacter(from: markdownSpecialChars) == nil {
            let plain = AttributedString(raw)
            inlineCache.setObject(StyledAttributedBox(plain), forKey: cacheKey)
            return plain
        }

        let opts = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        var attr = (try? AttributedString(markdown: raw, options: opts)) ?? AttributedString(raw)

        // Auto-linkify bare http(s):// and cross-harness session:// URLs in non-code runs
        // because Foundation's AttributedString(markdown:) does not auto-link bare URLs.
        autolinkBareURLs(in: &attr)

        // Style inline code, links, bold, and strikethrough runs to match Obsidian design tokens.
        for run in attr.runs {
            let range = run.range
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    attr[range].font = Font.system(size: 13.5 * scale, weight: .regular, design: .monospaced)
                    attr[range].foregroundColor = Color(hex: 0x93C5FD)
                    attr[range].backgroundColor = SHColor.surfaceBubble.opacity(0.92)
                }
                if intent.contains(.stronglyEmphasized) && !intent.contains(.code) {
                    attr[range].foregroundColor = SHColor.inkPrimary
                }
                if intent.contains(.strikethrough) {
                    attr[range].strikethroughStyle = .single
                    attr[range].foregroundColor = SHColor.inkMuted
                }
            }
            if run.link != nil {
                attr[range].foregroundColor = SHColor.brandAntigravity
                attr[range].underlineStyle = .single
            }
        }

        inlineCache.setObject(StyledAttributedBox(attr), forKey: cacheKey)
        return attr
    }

    private static let bareURLRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"(?i)\b(?:https?|file|conversation|session|sh|super-harness|antigravity|agy|codex|claude|muse|pi|opencode|grok)://[^\s<>"'\[\]]+"#
    )

    private static func autolinkBareURLs(in attr: inout AttributedString) {
        guard let regex = bareURLRegex else { return }
        let plain = String(attr.characters)
        let nsPlain = plain as NSString
        let matches = regex.matches(in: plain, range: NSRange(location: 0, length: nsPlain.length))
        guard !matches.isEmpty else { return }

        let trailingTrimChars = CharacterSet(charactersIn: ".,;:!?)")
        for match in matches {
            var rawSlice = nsPlain.substring(with: match.range)
            var trimCount = 0
            while let last = rawSlice.unicodeScalars.last, trailingTrimChars.contains(last) {
                // Keep balanced ')' if URL contains '(' (e.g. Wikipedia links)
                if last == ")" && rawSlice.filter({ $0 == "(" }).count >= rawSlice.filter({ $0 == ")" }).count {
                    break
                }
                rawSlice.removeLast()
                trimCount += 1
            }
            guard !rawSlice.isEmpty, let url = URL(string: rawSlice) else { continue }
            let adjustedNSRange = NSRange(location: match.range.location, length: match.range.length - trimCount)
            guard let swiftRange = Range(adjustedNSRange, in: plain),
                  let attrStart = AttributedString.Index(swiftRange.lowerBound, within: attr),
                  let attrEnd = AttributedString.Index(swiftRange.upperBound, within: attr),
                  attrStart < attrEnd else {
                continue
            }
            let attrRange = attrStart..<attrEnd
            // Never overwrite an existing markdown link. Inside inline code, linkify only when the
            // URL is the whole code span (`https://host/`): agents often write a link that way and
            // code styling looks tappable. A URL inside a longer code span is part of a command and
            // stays plain.
            var skip = false
            for run in attr[attrRange].runs {
                if run.link != nil {
                    skip = true
                    break
                }
                if run.inlinePresentationIntent?.contains(.code) == true {
                    // `run` is clipped to the URL; look up the full code span it belongs to.
                    let fullSpan = attr.runs.first { $0.range.lowerBound <= attrStart && attrStart < $0.range.upperBound }
                    let spanText = fullSpan.map { String(attr[$0.range].characters) } ?? ""
                    if spanText.trimmingCharacters(in: .whitespaces) != rawSlice {
                        skip = true
                        break
                    }
                }
            }
            if !skip {
                attr[attrRange].link = url
            }
        }
    }
}

// MARK: - SwiftUI GFM Markdown Renderer

public struct SHMarkdownView: View, Equatable {
    public let text: String
    public let isUserBubble: Bool

    nonisolated public static func == (lhs: SHMarkdownView, rhs: SHMarkdownView) -> Bool {
        lhs.text == rhs.text && lhs.isUserBubble == rhs.isUserBubble
    }

    public init(text: String, isUserBubble: Bool = false) {
        self.text = text
        self.isUserBubble = isUserBubble
    }

    public var body: some View {
        let blocks = SHMarkdownCache.blocks(for: text)
        SHMarkdownBlockListView(blocks: blocks, isUserBubble: isUserBubble)
    }
}

private struct SHMarkdownBlockListView: View {
    let blocks: [SHMarkdownBlock]
    let isUserBubble: Bool
    @Environment(\.shChatMetrics) private var metrics

    #if canImport(UIKit)
    private enum RenderSegment: Identifiable {
        case proseRun(id: Int, blocks: [SHMarkdownBlock])
        case single(SHMarkdownBlock)

        var id: Int {
            switch self {
            case .proseRun(let id, _): return id
            case .single(let block): return block.id
            }
        }
    }

    private static func isCoalesceableProse(_ block: SHMarkdownBlock) -> Bool {
        switch block {
        case .heading, .paragraph, .orderedList:
            return true
        case .unorderedList(_, let items):
            return items.allSatisfy { $0.taskChecked == nil }
        case .codeBlock, .image, .carousel, .blockquote, .table, .thematicBreak, .math:
            return false
        }
    }

    private var renderSegments: [RenderSegment] {
        var result: [RenderSegment] = []
        var run: [SHMarkdownBlock] = []
        for block in blocks {
            if Self.isCoalesceableProse(block) {
                run.append(block)
            } else {
                if !run.isEmpty {
                    result.append(.proseRun(id: run[0].id, blocks: run))
                    run.removeAll(keepingCapacity: true)
                }
                result.append(.single(block))
            }
        }
        if !run.isEmpty {
            result.append(.proseRun(id: run[0].id, blocks: run))
        }
        return result
    }
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: metrics.blockGap) {
            #if canImport(UIKit)
            ForEach(renderSegments) { segment in
                switch segment {
                case .proseRun(_, let runBlocks):
                    SHSelectableMarkdownText(
                        content: .proseRun(
                            blocks: runBlocks,
                            blockGap: metrics.blockGap,
                            listItemGap: metrics.listItemGap,
                            lineSpacing: metrics.lineSpacing
                        ),
                        isUserBubble: isUserBubble,
                        scale: metrics.scale
                    )
                    .fixedSize(horizontal: false, vertical: true)
                case .single(let block):
                    renderBlock(block)
                }
            }
            #else
            ForEach(blocks) { block in
                renderBlock(block)
            }
            #endif
        }
    }

    @ViewBuilder
    private func renderBlock(_ block: SHMarkdownBlock) -> some View {
        switch block {
        case .heading(_, let level, let content):
            inlineText(
                content,
                fontSize: headingPointSize(level) * metrics.scale,
                fontWeight: headingUIWeight(level),
                color: SHColor.inkPrimary,
                lineSpacing: 2
            )
            .padding(.top, level <= 2 ? 6 : 3)
            .fixedSize(horizontal: false, vertical: true)

        case .paragraph(_, let content):
            inlineText(
                content,
                fontSize: 15 * metrics.scale,
                fontWeight: .regular,
                color: isUserBubble ? SHColor.inkPrimary : SHColor.inkSecondary,
                lineSpacing: metrics.lineSpacing
            )
            .fixedSize(horizontal: false, vertical: true)

        case .codeBlock(_, let language, let code):
            SHCodeFenceCard(language: language, code: code)

        case .image(_, let alt, let source):
            SHMarkdownImageView(alt: alt, source: source)

        case .carousel(_, let slides):
            SHMarkdownCarouselView(slides: slides)

        case .blockquote(_, let nested):
            SHMarkdownBlockListView(blocks: nested, isUserBubble: false)
                .opacity(0.88)
                .padding(.leading, 11)
                .padding(.vertical, 2)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(SHColor.lineStrong)
                        .frame(width: 2.5)
                }

        case .unorderedList(_, let items):
            VStack(alignment: .leading, spacing: metrics.listItemGap) {
                ForEach(items) { item in
                    HStack(alignment: .top, spacing: 7) {
                        if let checked = item.taskChecked {
                            Image(systemName: checked ? "checkmark.square.fill" : "square")
                                .font(metrics.font(13.5, weight: .medium))
                                .foregroundStyle(checked ? SHColor.statusSuccess : SHColor.inkMuted)
                                .padding(.top, 2)
                        } else {
                            Text(item.indentLevel % 2 == 0 ? "•" : "◦")
                                .font(metrics.font(15, weight: .semibold))
                                .foregroundStyle(SHColor.inkMuted)
                                .frame(width: 10, alignment: .center)
                        }
                        inlineText(
                            item.text,
                            fontSize: 15 * metrics.scale,
                            fontWeight: .regular,
                            color: isUserBubble ? SHColor.inkPrimary : SHColor.inkSecondary,
                            lineSpacing: metrics.lineSpacing
                        )
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.leading, CGFloat(item.indentLevel) * 16)
                }
            }

        case .orderedList(_, let items):
            VStack(alignment: .leading, spacing: metrics.listItemGap) {
                ForEach(items) { item in
                    HStack(alignment: .top, spacing: 6) {
                        Text("\(item.ordinal ?? 1).")
                            .font(metrics.font(14, weight: .medium, design: .monospaced))
                            .foregroundStyle(SHColor.inkMuted)
                            .frame(minWidth: 20 * metrics.scale, alignment: .trailing)
                        inlineText(
                            item.text,
                            fontSize: 15 * metrics.scale,
                            fontWeight: .regular,
                            color: isUserBubble ? SHColor.inkPrimary : SHColor.inkSecondary,
                            lineSpacing: metrics.lineSpacing
                        )
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.leading, CGFloat(item.indentLevel) * 16)
                }
            }

        case .table(_, let headers, let alignments, let rows):
            SHMarkdownTableView(headers: headers, alignments: alignments, rows: rows)

        case .math(_, let tex):
            SHMathBlockView(tex: tex, color: isUserBubble ? SHColor.inkPrimary : SHColor.inkSecondary)

        case .thematicBreak:
            Rectangle()
                .fill(SHColor.lineSubtle)
                .frame(height: 1)
                .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func inlineText(
        _ raw: String,
        fontSize: CGFloat,
        fontWeight: SHPlatformFontWeight,
        color: Color,
        lineSpacing: CGFloat
    ) -> some View {
        #if canImport(UIKit)
        SHSelectableMarkdownText(
            content: .single(
                raw: raw,
                fontSize: fontSize,
                fontWeight: fontWeight,
                baseColor: color,
                lineSpacing: lineSpacing
            ),
            isUserBubble: isUserBubble,
            scale: metrics.scale
        )
        #else
        let attr = SHMarkdownCache.inlineAttributedString(for: raw, isUserBubble: isUserBubble, scale: metrics.scale)
        Text(attr)
            .font(.system(size: fontSize))
            .foregroundStyle(color)
            .lineSpacing(lineSpacing)
            .textSelection(.enabled)
        #endif
    }

    private func headingPointSize(_ level: Int) -> CGFloat {
        switch level {
        case 1: return 18
        case 2: return 16.5
        case 3: return 15
        case 4: return 14.5
        default: return 14
        }
    }

    private func headingUIWeight(_ level: Int) -> SHPlatformFontWeight {
        switch level {
        case 1: return .bold
        case 2, 3, 4: return .semibold
        default: return .medium
        }
    }
}

#if canImport(UIKit)
private typealias SHPlatformFontWeight = UIFont.Weight

/// Read-only non-scrolling UITextView that provides native iOS draggable text selection handles
/// and native long-press link menus ("Open in Browser" / "Copy Link") inside SwiftUI transcripts.
private struct SHSelectableMarkdownText: UIViewRepresentable {
    enum Content {
        case proseRun(blocks: [SHMarkdownBlock], blockGap: CGFloat, listItemGap: CGFloat, lineSpacing: CGFloat)
        case single(raw: String, fontSize: CGFloat, fontWeight: UIFont.Weight, baseColor: Color, lineSpacing: CGFloat)
    }

    let content: Content
    let isUserBubble: Bool
    let scale: CGFloat

    @Environment(\.lineLimit) private var lineLimit
    @Environment(\.openURL) private var openURL

    private var renderKey: String {
        switch content {
        case .proseRun(let blocks, let blockGap, let listItemGap, let lineSpacing):
            var key = "p|\(isUserBubble ? 1 : 0)|\(Int((scale * 100).rounded()))|\(Int((blockGap * 10).rounded()))|\(Int((listItemGap * 10).rounded()))|\(Int((lineSpacing * 10).rounded()))|\(lineLimit ?? 0)"
            for b in blocks {
                switch b {
                case .heading(_, let l, let t): key += "|h\(l):\(t)"
                case .paragraph(_, let t): key += "|p:\(t)"
                case .unorderedList(_, let items):
                    for it in items { key += "|u\(it.indentLevel):\(it.text)" }
                case .orderedList(_, let items):
                    for it in items { key += "|o\(it.indentLevel).\(it.ordinal ?? 1):\(it.text)" }
                default: break
                }
            }
            return key
        case .single(let raw, let fontSize, let fontWeight, _, let lineSpacing):
            return "s|\(isUserBubble ? 1 : 0)|\(Int((fontSize * 10).rounded()))|\(fontWeight.rawValue)|\(Int((lineSpacing * 10).rounded()))|\(Int((scale * 100).rounded()))|\(lineLimit ?? 0)|\(raw)"
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(openURL: openURL)
    }

    func makeUIView(context: Context) -> UITextView {
        // TextKit 1 is substantially faster to instantiate and measure for static read-only transcript
        // blocks while preserving native draggable selection handles and iOS 17+ UITextItem link menus.
        let tv = UITextView(usingTextLayoutManager: false)
        tv.delegate = context.coordinator
        tv.isEditable = false
        tv.isSelectable = true
        tv.isScrollEnabled = false
        tv.backgroundColor = .clear
        tv.textContainerInset = .zero
        tv.textContainer.lineFragmentPadding = 0
        tv.textContainer.lineBreakMode = .byTruncatingTail
        tv.adjustsFontForContentSizeCategory = false
        tv.tintColor = UIColor(SHColor.accentInfo)
        tv.linkTextAttributes = [
            .foregroundColor: UIColor(SHColor.brandAntigravity),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.required, for: .vertical)
        applyContent(to: tv, coordinator: context.coordinator)
        return tv
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        context.coordinator.openURL = openURL
        applyContent(to: uiView, coordinator: context.coordinator)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let rawW: CGFloat
        if let pw = proposal.width, pw.isFinite, pw > 1 {
            rawW = pw
        } else if uiView.bounds.width > 1 {
            rawW = uiView.bounds.width
        } else {
            return nil
        }
        let widthBucket = Int((rawW * 2).rounded())
        let sizeKey = "\(widthBucket)|\(context.coordinator.lastRenderKey)"
        if let cached = SHMarkdownCache.cachedSize(forKey: sizeKey) {
            return cached
        }
        let fitting = uiView.sizeThatFits(CGSize(width: rawW, height: .greatestFiniteMagnitude))
        let w = isUserBubble ? min(rawW, ceil(fitting.width)) : rawW
        let result = CGSize(width: max(1, w), height: max(1, ceil(fitting.height)))
        SHMarkdownCache.storeCachedSize(result, forKey: sizeKey)
        return result
    }

    private func applyContent(to tv: UITextView, coordinator: Coordinator) {
        let key = renderKey
        guard coordinator.lastRenderKey != key else { return }
        coordinator.lastRenderKey = key
        tv.textContainer.maximumNumberOfLines = lineLimit ?? 0
        tv.attributedText = buildNSAttributedString(cacheKey: key)
        tv.invalidateIntrinsicContentSize()
    }

    private func buildNSAttributedString(cacheKey: String) -> NSAttributedString {
        switch content {
        case .proseRun(let blocks, let blockGap, let listItemGap, let lineSpacing):
            return SHMarkdownCache.proseAttributedString(
                blocks: blocks,
                cacheKey: cacheKey,
                isUserBubble: isUserBubble,
                scale: scale,
                blockGap: blockGap,
                listItemGap: listItemGap,
                lineSpacing: lineSpacing
            )
        case .single(let raw, let fontSize, let fontWeight, let baseColor, let lineSpacing):
            if let hit = SHMarkdownCache.cachedNSAttributedString(forKey: cacheKey) { return hit }
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = lineSpacing
            paragraph.lineBreakMode = .byWordWrapping
            let out = NSMutableAttributedString()
            SHMarkdownCache.appendInlineStyled(
                raw,
                to: out,
                isUserBubble: isUserBubble,
                fontSize: fontSize,
                fontWeight: fontWeight,
                baseUIColor: UIColor(baseColor),
                paragraphStyle: paragraph,
                scale: scale
            )
            let final = NSAttributedString(attributedString: out)
            SHMarkdownCache.storeNSAttributedString(final, forKey: cacheKey)
            return final
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var openURL: OpenURLAction
        var lastRenderKey: String = ""

        init(openURL: OpenURLAction) {
            self.openURL = openURL
        }

        func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            if case .link(let url) = textItem.content {
                return UIAction { [weak self] _ in
                    self?.openURL(url)
                }
            }
            return defaultAction
        }

        func textView(
            _ textView: UITextView,
            menuConfigurationFor textItem: UITextItem,
            defaultMenu: UIMenu
        ) -> UITextItem.MenuConfiguration? {
            guard case .link(let url) = textItem.content else {
                return nil
            }
            let scheme = url.scheme?.lowercased()
            if scheme == "file" || (scheme == nil && FilePreviewTarget.parse(from: url) != nil) {
                let target = FilePreviewTarget.parse(from: url)
                let previewAction = UIAction(
                    title: "Preview File",
                    image: UIImage(systemName: "doc.text.magnifyingglass")
                ) { [weak self] _ in
                    self?.openURL(url)
                }
                let copyPathAction = UIAction(
                    title: "Copy Path",
                    image: UIImage(systemName: "doc.on.doc")
                ) { _ in
                    UIPasteboard.general.string = target?.path ?? url.path
                }
                let copyLinkAction = UIAction(
                    title: "Copy Link",
                    image: UIImage(systemName: "link")
                ) { _ in
                    UIPasteboard.general.string = url.absoluteString
                }
                let menu = UIMenu(title: target?.path ?? url.path, children: [previewAction, copyPathAction, copyLinkAction])
                return UITextItem.MenuConfiguration(menu: menu)
            }
            let isSessionLink = scheme == "session"
            let openAction = UIAction(
                title: isSessionLink ? "Open Session" : "Open in Browser",
                image: UIImage(systemName: isSessionLink ? "arrow.right.circle" : "safari")
            ) { [weak self] _ in
                self?.openURL(url)
            }
            let copyAction = UIAction(
                title: "Copy Link",
                image: UIImage(systemName: "doc.on.doc")
            ) { _ in
                UIPasteboard.general.string = url.absoluteString
            }
            let menu = UIMenu(title: url.absoluteString, children: [openAction, copyAction])
            return UITextItem.MenuConfiguration(menu: menu)
        }
    }
}
#else
private typealias SHPlatformFontWeight = Font.Weight
#endif

/// Pure layout, truncation detection, and GFM export helpers for `SHMarkdownTableView`,
/// kept independent of SwiftUI so column widths and expandability rules are unit-testable.
/// Display math, centred when it fits and scrolling sideways when it's wider than the bubble.
/// Shows the LaTeX source when SwiftMath can't render it.
private struct SHMathBlockView: View {
    let tex: String
    let color: Color
    @Environment(\.shChatMetrics) private var metrics

    var body: some View {
        if let rendered = SHMathRenderer.render(tex, fontSize: 16.5 * metrics.scale, color: UIColor(color), display: true) {
            let image = Image(uiImage: rendered.image)
            ViewThatFits(in: .horizontal) {
                image
                    .frame(maxWidth: .infinity, alignment: .center)
                ScrollView(.horizontal, showsIndicators: false) {
                    image
                }
            }
            .padding(.vertical, 2)
            .accessibilityLabel(tex)
        } else {
            Text(tex)
                .font(metrics.font(13.5, weight: .regular, design: .monospaced))
                .foregroundStyle(color)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

public enum SHMarkdownTableLayout {
    public nonisolated static let collapsedLineLimit: Int = 3

    /// Strips inline markdown punctuation (`**`, `` ` ``, `[label](url)`) so column sizing
    /// measures visible characters rather than raw syntax markers.
    public nonisolated static func plainTextLength(of raw: String) -> Int {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while let openBracket = text.firstIndex(of: "["),
              let closeBracket = text[openBracket...].firstIndex(of: "]"),
              closeBracket < text.endIndex,
              text.index(after: closeBracket) < text.endIndex,
              text[text.index(after: closeBracket)] == "(",
              let closeParen = text[closeBracket...].firstIndex(of: ")") {
            let label = text[text.index(after: openBracket)..<closeBracket]
            text.replaceSubrange(openBracket...closeParen, with: label)
        }
        let stripped = text.replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "~~", with: "")
            .replacingOccurrences(of: "`", with: "")
        return stripped.count
    }

    /// True when column 0 holds concise row labels (dates, names, keys) so it can be rendered
    /// in primary medium ink for effortless scannability without extra borders or chrome.
    public nonisolated static func isCompactLabelColumn(headers: [String], rows: [[String]]) -> Bool {
        guard headers.count >= 2, !rows.isEmpty else { return false }
        let maxHeader = headers.first.map { plainTextLength(of: $0) } ?? 0
        let maxCell = rows.compactMap(\.first).map { plainTextLength(of: $0) }.max() ?? 0
        return maxCell > 0 && maxCell <= 22 && maxHeader <= 22
    }

    /// Computes explicit column widths tailored to each column's visible text length.
    /// When the natural total width is narrower than `availableWidth`, surplus width is
    /// distributed into wider/prose columns so the table always fills the card edge-to-edge.
    public nonisolated static func columnWidths(
        headers: [String],
        rows: [[String]],
        scale: CGFloat = 1.0,
        availableWidth: CGFloat = 0,
        maxColumnWidth: CGFloat = 244
    ) -> [CGFloat] {
        let colCount = max(headers.count, rows.map(\.count).max() ?? 0)
        guard colCount > 0 else { return [] }
        let minW = (84 * scale).rounded()
        let maxW = (maxColumnWidth * scale).rounded()
        let approxCharWidth: CGFloat = 7.6 * scale
        let horizontalPadding: CGFloat = 28 // 14pt leading + 14pt trailing

        var maxLens: [Int] = []
        var widths: [CGFloat] = []
        for col in 0..<colCount {
            let headerLen = col < headers.count ? plainTextLength(of: headers[col]) : 0
            var maxCellLen = headerLen
            for row in rows where col < row.count {
                maxCellLen = max(maxCellLen, plainTextLength(of: row[col]))
            }
            maxLens.append(maxCellLen)
            let ideal = CGFloat(maxCellLen) * approxCharWidth + horizontalPadding
            widths.append(min(maxW, max(minW, ideal.rounded())))
        }

        let naturalTotal = widths.reduce(0, +)
        if availableWidth > naturalTotal + 1 {
            let extra = availableWidth - naturalTotal
            // Prefer expanding longer/prose columns so narrow label columns (like dates or names)
            // stay crisp and proportional while prose fills the full card width.
            let proseIndices = widths.indices.filter { maxLens[$0] > 22 }
            let targetIndices = proseIndices.isEmpty ? Array(widths.indices) : proseIndices
            let weightSum = targetIndices.reduce(CGFloat(0)) { $0 + max(1, CGFloat(maxLens[$1])) }
            var distributed: CGFloat = 0
            for (pos, idx) in targetIndices.enumerated() {
                let share: CGFloat
                if pos == targetIndices.count - 1 {
                    share = extra - distributed
                } else {
                    share = (extra * (max(1, CGFloat(maxLens[idx])) / weightSum)).rounded()
                    distributed += share
                }
                widths[idx] += share
            }
        }
        return widths
    }

    /// Estimates whether any cell in `row` is likely to exceed `collapsedLineLimit` lines at the
    /// computed column widths.
    public nonisolated static func rowLikelyTruncates(
        row: [String],
        columnWidths: [CGFloat],
        scale: CGFloat = 1.0,
        lineLimit: Int = collapsedLineLimit
    ) -> Bool {
        let approxCharWidth: CGFloat = 7.4 * scale
        let horizontalPadding: CGFloat = 28
        for (col, cell) in row.enumerated() {
            if cell.contains("\n") { return true }
            let colW = col < columnWidths.count ? columnWidths[col] : 180 * scale
            let usableW = max(44, colW - horizontalPadding)
            let charsPerLine = max(8, Int((usableW / approxCharWidth).rounded(.down)))
            if plainTextLength(of: cell) > charsPerLine * lineLimit - 4 {
                return true
            }
        }
        return false
    }

    /// Reconstructs a clean GFM pipe table for clipboard copy.
    public nonisolated static func markdownString(
        headers: [String],
        alignments: [SHMarkdownAlignment],
        rows: [[String]]
    ) -> String {
        func escape(_ cell: String) -> String {
            cell.replacingOccurrences(of: "|", with: "\\|")
                .replacingOccurrences(of: "\n", with: " ")
        }
        let colCount = max(headers.count, rows.map(\.count).max() ?? 0)
        guard colCount > 0 else { return "" }
        let paddedHeaders = (0..<colCount).map { $0 < headers.count ? escape(headers[$0]) : "" }
        let sepRow = (0..<colCount).map { idx -> String in
            let align = idx < alignments.count ? alignments[idx] : .leading
            switch align {
            case .leading: return "---"
            case .center: return ":---:"
            case .trailing: return "---:"
            }
        }
        var lines: [String] = [
            "| \(paddedHeaders.joined(separator: " | ")) |",
            "| \(sepRow.joined(separator: " | ")) |",
        ]
        for row in rows {
            let cells = (0..<colCount).map { $0 < row.count ? escape(row[$0]) : "" }
            lines.append("| \(cells.joined(separator: " | ")) |")
        }
        return lines.joined(separator: "\n")
    }
}

struct SHMarkdownTableView: View {
    let headers: [String]
    let alignments: [SHMarkdownAlignment]
    let rows: [[String]]
    var initialExpandedRows: Set<Int> = []

    @Environment(\.shChatMetrics) private var metrics
    @State private var expandedRows: Set<Int>
    @State private var containerWidth: CGFloat = 0
    @State private var canScrollRight: Bool = false
    @State private var isSheetPresented = false

    init(
        headers: [String],
        alignments: [SHMarkdownAlignment],
        rows: [[String]],
        initialExpandedRows: Set<Int> = []
    ) {
        self.headers = headers
        self.alignments = alignments
        self.rows = rows
        self.initialExpandedRows = initialExpandedRows
        self._expandedRows = State(initialValue: initialExpandedRows)
    }

    private var colWidths: [CGFloat] {
        SHMarkdownTableLayout.columnWidths(
            headers: headers,
            rows: rows,
            scale: metrics.scale,
            availableWidth: containerWidth
        )
    }

    var body: some View {
        let widths = colWidths
        let totalWidth = max(containerWidth, widths.reduce(0, +))
        let hasHorizontalOverflow = containerWidth > 0 && totalWidth > containerWidth + 2
        let showRightFade = hasHorizontalOverflow && canScrollRight
        let hasLabelCol = SHMarkdownTableLayout.isCompactLabelColumn(headers: headers, rows: rows)
        let truncatableIndices = Set(rows.indices.filter {
            SHMarkdownTableLayout.rowLikelyTruncates(row: rows[$0], columnWidths: widths, scale: metrics.scale)
        })
        let allExpanded = !truncatableIndices.isEmpty && truncatableIndices.isSubset(of: expandedRows)

        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                // Single quiet header row spanning the full uniform width
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { colIdx, header in
                        let align = colIdx < alignments.count ? alignments[colIdx] : .leading
                        let width = colIdx < widths.count ? widths[colIdx] : 160
                        Text(SHMarkdownCache.inlineAttributedString(for: header, isUserBubble: false, scale: metrics.scale))
                            .font(metrics.font(12.5, weight: .semibold))
                            .foregroundStyle(SHColor.inkSecondary)
                            .multilineTextAlignment(align.textAlignment)
                            .lineSpacing(2)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .frame(width: width, alignment: align.topAlignedSwiftUIAlignment)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(SHColor.surfaceRaised)

                Rectangle()
                    .fill(SHColor.lineSubtle)
                    .frame(width: totalWidth, height: 0.5)

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    let isExpanded = expandedRows.contains(rowIdx)
                    let rowBg: Color = {
                        if isExpanded { return SHColor.surfaceRaised.opacity(0.42) }
                        return rowIdx % 2 == 1 ? SHColor.surfaceCode.opacity(0.32) : .clear
                    }()

                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { colIdx, cell in
                            let align = colIdx < alignments.count ? alignments[colIdx] : .leading
                            let width = colIdx < widths.count ? widths[colIdx] : 160
                            let isLabelCell = hasLabelCol && colIdx == 0
                            Text(SHMarkdownCache.inlineAttributedString(for: cell, isUserBubble: false, scale: metrics.scale))
                                .font(isLabelCell ? metrics.font(13, weight: .medium) : metrics.font(13.5))
                                .foregroundStyle(isLabelCell || isExpanded ? SHColor.inkPrimary : SHColor.inkSecondary)
                                .multilineTextAlignment(align.textAlignment)
                                .lineSpacing(2.5)
                                .lineLimit(isExpanded ? nil : SHMarkdownTableLayout.collapsedLineLimit)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 11)
                                .frame(width: width, alignment: align.topAlignedSwiftUIAlignment)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(rowBg)
                    .contentShape(Rectangle())
                    .onTapGesture {
                        #if canImport(UIKit)
                        UISelectionFeedbackGenerator().selectionChanged()
                        #endif
                        withAnimation(.snappy(duration: 0.22)) {
                            if expandedRows.contains(rowIdx) {
                                expandedRows.remove(rowIdx)
                            } else {
                                expandedRows.insert(rowIdx)
                            }
                        }
                    }
                    .accessibilityHint(isExpanded ? "Double tap to collapse row" : "Double tap to expand row")

                    if rowIdx < rows.count - 1 {
                        Rectangle()
                            .fill(SHColor.lineHairline)
                            .frame(width: totalWidth, height: 0.5)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .onScrollGeometryChange(for: Bool.self) { geo in
            geo.contentSize.width > geo.containerSize.width + 2
                && geo.visibleRect.maxX < geo.contentSize.width - 4
        } action: { _, hasMoreRight in
            if canScrollRight != hasMoreRight {
                canScrollRight = hasMoreRight
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SHColor.surfaceSubtle)
        .overlay(alignment: .trailing) {
            if showRightFade {
                LinearGradient(
                    colors: [SHColor.surfaceSubtle.opacity(0), SHColor.surfaceSubtle.opacity(0.92)],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 22)
                .allowsHitTesting(false)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .strokeBorder(SHColor.lineSubtle, lineWidth: 0.75)
        )
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width.rounded()
        } action: { newWidth in
            if newWidth > 0 && abs(containerWidth - newWidth) > 0.5 {
                containerWidth = newWidth
            }
        }
        .contextMenu {
            if !truncatableIndices.isEmpty {
                Button {
                    withAnimation(.snappy(duration: 0.22)) {
                        if allExpanded {
                            expandedRows.removeAll()
                        } else {
                            expandedRows.formUnion(truncatableIndices)
                        }
                    }
                } label: {
                    Label(
                        allExpanded ? "Collapse Rows" : "Expand All Rows",
                        systemImage: allExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"
                    )
                }
            }
            Button {
                isSheetPresented = true
            } label: {
                Label("Open Full Table", systemImage: "rectangle.expand.vertical")
            }
            Button {
                let md = SHMarkdownTableLayout.markdownString(
                    headers: headers,
                    alignments: alignments,
                    rows: rows
                )
                #if canImport(UIKit)
                UIPasteboard.general.string = md
                #endif
            } label: {
                Label("Copy Table", systemImage: "doc.on.doc")
            }
        }
        .sheet(isPresented: $isSheetPresented) {
            SHMarkdownTableSheet(headers: headers, alignments: alignments, rows: rows)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }
}

/// Full-width readable table sheet offering stacked key-value Cards (default on iPhone, zero
/// horizontal scroll, full selectable text & links) and an unwrapped 2D Grid view.
private struct SHMarkdownTableSheet: View {
    enum Mode: String, CaseIterable {
        case cards = "Cards"
        case grid = "Grid"
    }

    let headers: [String]
    let alignments: [SHMarkdownAlignment]
    let rows: [[String]]

    @Environment(\.dismiss) private var dismiss
    @Environment(\.shChatMetrics) private var metrics
    @State private var mode: Mode = .cards
    @State private var copied = false

    private var usesFirstColumnAsCardTitle: Bool {
        guard headers.count >= 2, !rows.isEmpty else { return false }
        let longestFirst = rows.map { $0.first.map { SHMarkdownTableLayout.plainTextLength(of: $0) } ?? 0 }.max() ?? 0
        return longestFirst > 0 && longestFirst <= 64
    }

    var body: some View {
        NavigationStack {
            Group {
                switch mode {
                case .cards:
                    cardsBody
                case .grid:
                    gridBody
                }
            }
            .background(SHColor.surfaceCanvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Picker("Layout", selection: $mode) {
                        ForEach(Mode.allCases, id: \.self) { item in
                            Text(item.rawValue).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 156)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        let md = SHMarkdownTableLayout.markdownString(
                            headers: headers,
                            alignments: alignments,
                            rows: rows
                        )
                        #if canImport(UIKit)
                        UIPasteboard.general.string = md
                        #endif
                        copied = true
                        Task {
                            try? await Task.sleep(nanoseconds: 1_400_000_000)
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .foregroundStyle(copied ? SHColor.statusSuccess : SHColor.inkSecondary)
                    }
                    .accessibilityLabel("Copy table as Markdown")

                    Button("Done") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }

    private var cardsBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    VStack(alignment: .leading, spacing: 10) {
                        if usesFirstColumnAsCardTitle, let firstVal = row.first, !firstVal.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                if let firstHeader = headers.first, !firstHeader.isEmpty {
                                    Text(firstHeader)
                                        .font(metrics.font(11, weight: .medium))
                                        .foregroundStyle(SHColor.inkFaint)
                                }
                                Text(SHMarkdownCache.inlineAttributedString(for: firstVal, isUserBubble: false, scale: metrics.scale))
                                    .font(metrics.font(15, weight: .semibold))
                                    .foregroundStyle(SHColor.inkPrimary)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Divider().overlay(SHColor.lineHairline)
                        }

                        let startCol = usesFirstColumnAsCardTitle ? 1 : 0
                        ForEach(startCol..<row.count, id: \.self) { colIdx in
                            let val = row[colIdx].trimmingCharacters(in: .whitespacesAndNewlines)
                            if !val.isEmpty {
                                VStack(alignment: .leading, spacing: 3) {
                                    if colIdx < headers.count, !headers[colIdx].isEmpty {
                                        Text(SHMarkdownCache.inlineAttributedString(for: headers[colIdx], isUserBubble: false, scale: metrics.scale))
                                            .font(metrics.font(11.5, weight: .semibold))
                                            .foregroundStyle(SHColor.inkMuted)
                                    }
                                    Text(SHMarkdownCache.inlineAttributedString(for: val, isUserBubble: false, scale: metrics.scale))
                                        .font(metrics.font(14))
                                        .foregroundStyle(SHColor.inkPrimary)
                                        .lineSpacing(2.5)
                                        .textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(SHColor.surfaceRaised, in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                            .strokeBorder(SHColor.lineSubtle, lineWidth: 0.75)
                    )
                    .accessibilityIdentifier("table.sheet.card.\(rowIdx)")
                }
            }
            .padding(SHLayout.screenPad)
        }
    }

    private var gridBody: some View {
        let widths = SHMarkdownTableLayout.columnWidths(
            headers: headers,
            rows: rows,
            scale: metrics.scale,
            maxColumnWidth: 280
        )
        let totalWidth = widths.reduce(0, +)
        let hasLabelCol = SHMarkdownTableLayout.isCompactLabelColumn(headers: headers, rows: rows)

        return ScrollView([.horizontal, .vertical]) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { colIdx, header in
                        let align = colIdx < alignments.count ? alignments[colIdx] : .leading
                        let width = colIdx < widths.count ? widths[colIdx] : 180
                        Text(SHMarkdownCache.inlineAttributedString(for: header, isUserBubble: false, scale: metrics.scale))
                            .font(metrics.font(12.5, weight: .semibold))
                            .foregroundStyle(SHColor.inkSecondary)
                            .multilineTextAlignment(align.textAlignment)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .frame(width: width, alignment: align.topAlignedSwiftUIAlignment)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(SHColor.surfaceRaised)

                Rectangle()
                    .fill(SHColor.lineSubtle)
                    .frame(width: totalWidth, height: 0.5)

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { colIdx, cell in
                            let align = colIdx < alignments.count ? alignments[colIdx] : .leading
                            let width = colIdx < widths.count ? widths[colIdx] : 180
                            let isLabelCell = hasLabelCol && colIdx == 0
                            Text(SHMarkdownCache.inlineAttributedString(for: cell, isUserBubble: false, scale: metrics.scale))
                                .font(isLabelCell ? metrics.font(13, weight: .medium) : metrics.font(13.5))
                                .foregroundStyle(isLabelCell ? SHColor.inkPrimary : SHColor.inkSecondary)
                                .multilineTextAlignment(align.textAlignment)
                                .lineSpacing(2.5)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 11)
                                .frame(width: width, alignment: align.topAlignedSwiftUIAlignment)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(rowIdx % 2 == 1 ? SHColor.surfaceCode.opacity(0.32) : .clear)

                    if rowIdx < rows.count - 1 {
                        Rectangle()
                            .fill(SHColor.lineHairline)
                            .frame(width: totalWidth, height: 0.5)
                    }
                }
            }
            .background(SHColor.surfaceSubtle)
            .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                    .strokeBorder(SHColor.lineSubtle, lineWidth: 0.75)
            )
            .padding(SHLayout.screenPad)
        }
    }
}

public struct SHCodeFenceCard: View {
    public let language: String
    public let code: String
    @State private var copied = false
    @Environment(\.shChatMetrics) private var metrics

    public init(language: String, code: String) {
        self.language = language
        self.code = code
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(SHTypography.monoSmall)
                    .foregroundStyle(SHColor.inkFaint)
                Spacer()
                Button {
                    #if canImport(UIKit)
                    UIPasteboard.general.string = code
                    #endif
                    copied = true
                    Task {
                        try? await Task.sleep(nanoseconds: 1_400_000_000)
                        copied = false
                    }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(copied ? SHColor.statusSuccess : SHColor.inkMuted)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(SHColor.surfaceRail)

            Divider().overlay(SHColor.lineHairline)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(metrics.mono)
                    .foregroundStyle(SHColor.inkPrimary)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(SHColor.surfaceCode)
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .strokeBorder(SHColor.lineHairline, lineWidth: 0.75)
        )
    }
}

// MARK: - Fast Single-Pass Code Syntax Highlighter

/// Zero-dependency, O(n) UTF-8 lexical scanner for source files in `FilePreviewSheet`.
/// Scans the full file once (preserving multi-line comments/strings across line boundaries)
/// into lightweight byte-offset spans, then materializes `AttributedString` per visible line
/// on demand so even 2,000+ line files open and scroll at 120Hz.
public enum SHCodeSyntaxHighlighter {
    public enum Language: String, Sendable, Equatable {
        case swift
        case typescript
        case python
        case rust
        case go
        case cFamily
        case shell
        case json
        case yaml
        case markup
        case css
        case sql
        case markdown
        case plain

        public static func detect(fileName: String, hint: String? = nil) -> Language {
            if let hint, !hint.isEmpty {
                let h = hint.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
                if let matched = fromToken(h) { return matched }
            }
            let lower = fileName.lowercased()
            if lower == "dockerfile" || lower == "makefile" || lower.hasSuffix(".mk") { return .shell }
            if lower == "podfile" || lower == "gemfile" { return .python }
            let ext = (lower as NSString).pathExtension
            return fromToken(ext) ?? .plain
        }

        private static func fromToken(_ token: String) -> Language? {
            switch token {
            case "swift": return .swift
            case "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "typescript", "javascript": return .typescript
            case "py", "pyi", "python", "rb", "ruby": return .python
            case "rs", "rust": return .rust
            case "go", "golang": return .go
            case "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "java", "kt", "kts", "cs", "zig", "dart":
                return .cFamily
            case "sh", "bash", "zsh", "fish", "shell", "env", "conf", "ini": return .shell
            case "json", "jsonc", "jsonl", "arb": return .json
            case "yml", "yaml", "toml": return .yaml
            case "html", "htm", "xml", "svg", "plist", "xcconfig", "entitlements", "storyboard", "xib":
                return .markup
            case "css", "scss", "sass", "less": return .css
            case "sql": return .sql
            case "md", "markdown", "mdx": return .markdown
            default: return nil
            }
        }
    }

    public enum TokenKind: UInt8, Sendable, Equatable {
        case keyword
        case type
        case string
        case number
        case comment
        case attribute
        case function
        case property
    }

    public struct TokenSpan: Sendable, Equatable {
        /// UTF-8 byte offset range within the line.
        public let start: Int
        public let end: Int
        public let kind: TokenKind

        public init(start: Int, end: Int, kind: TokenKind) {
            self.start = start
            self.end = end
            self.kind = kind
        }
    }

    public struct HighlightedDocument: Sendable {
        public let lines: [String]
        public let tokensByLine: [[TokenSpan]]
        public let maxLineLength: Int
        public let language: Language

        public func attributedLine(at index: Int) -> AttributedString {
            guard index >= 0 && index < lines.count else { return AttributedString(" ") }
            let line = lines[index]
            if line.isEmpty { return AttributedString(" ") }
            let spans = tokensByLine[index]
            if spans.isEmpty {
                var plain = AttributedString(line)
                plain.foregroundColor = SHColor.inkPrimary
                return plain
            }
            return SHCodeSyntaxHighlighter.buildAttributedString(line: line, spans: spans)
        }
    }

    // Obsidian-harmonized palette (high contrast on #0E1015, zero purple to match SHColor).
    public static func color(for kind: TokenKind) -> Color {
        switch kind {
        case .keyword: return Color(hex: 0xF28B82)   // warm coral
        case .type: return Color(hex: 0xFFAB70)      // soft amber
        case .string: return Color(hex: 0x85E89D)    // crisp mint
        case .number: return Color(hex: 0x7DD3FC)    // sky cyan
        case .comment: return Color(hex: 0x6E7681)   // cool slate
        case .attribute: return Color(hex: 0xFBBF24) // warm gold
        case .function: return Color(hex: 0x79B8FF)  // bright blue
        case .property: return Color(hex: 0xB9D4F5)  // soft ice
        }
    }

    public static func highlight(
        content: String,
        fileName: String,
        languageHint: String? = nil
    ) -> HighlightedDocument {
        let language = Language.detect(fileName: fileName, hint: languageHint)
        let normalized = content
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let rawLines = normalized.split(separator: "\n", omittingEmptySubsequences: false)
        var lines: [String] = []
        lines.reserveCapacity(rawLines.count)
        var maxLen = 0
        for sub in rawLines {
            let expanded = sub.contains("\t") ? sub.replacingOccurrences(of: "\t", with: "    ") : String(sub)
            let count = expanded.count
            if count > maxLen { maxLen = count }
            lines.append(expanded)
        }

        var tokensByLine: [[TokenSpan]] = []
        tokensByLine.reserveCapacity(lines.count)

        if language == .plain {
            tokensByLine = Array(repeating: [], count: lines.count)
            return HighlightedDocument(lines: lines, tokensByLine: tokensByLine, maxLineLength: maxLen, language: language)
        }

        var state = ScannerState()
        for line in lines {
            if line.isEmpty {
                tokensByLine.append([])
                continue
            }
            tokensByLine.append(scanLine(line, language: language, state: &state))
        }

        return HighlightedDocument(lines: lines, tokensByLine: tokensByLine, maxLineLength: maxLen, language: language)
    }

    static func buildAttributedString(line: String, spans: [TokenSpan]) -> AttributedString {
        var result = AttributedString()
        let utf8 = line.utf8
        let totalBytes = utf8.count
        var cursorIdx = utf8.startIndex
        var cursorByte = 0

        @inline(__always)
        func advance(to targetByte: Int) -> String.UTF8View.Index {
            let clamped = min(max(targetByte, cursorByte), totalBytes)
            let delta = clamped - cursorByte
            if delta > 0 {
                cursorIdx = utf8.index(cursorIdx, offsetBy: delta)
                cursorByte = clamped
            }
            return cursorIdx
        }

        for span in spans {
            let s = max(span.start, cursorByte)
            let e = min(span.end, totalBytes)
            if e <= s { continue }
            if s > cursorByte {
                let startIdx = cursorIdx
                let endIdx = advance(to: s)
                let sub = String(line[startIdx..<endIdx])
                var part = AttributedString(sub)
                part.foregroundColor = SHColor.inkPrimary
                result.append(part)
            }
            let tokStart = advance(to: s)
            let tokEnd = advance(to: e)
            let chunk = String(line[tokStart..<tokEnd])
            var part = AttributedString(chunk)
            part.foregroundColor = color(for: span.kind)
            result.append(part)
        }

        if cursorByte < totalBytes {
            let tail = String(line[cursorIdx..<utf8.endIndex])
            var part = AttributedString(tail)
            part.foregroundColor = SHColor.inkPrimary
            result.append(part)
        }
        return result
    }

    // MARK: - Stateful UTF-8 Scanner

    private struct ScannerState {
        var blockCommentDepth: Int = 0
        var inHtmlComment: Bool = false
        var multiQuoteChar: UInt8 = 0 // `"` or `'` for triple-quoted strings, `` ` `` for JS template
    }

    private static func scanLine(_ line: String, language: Language, state: inout ScannerState) -> [TokenSpan] {
        switch language {
        case .json:
            return scanJSONLine(line)
        case .yaml:
            return scanYAMLLine(line)
        case .markdown:
            return scanMarkdownLine(line)
        case .markup:
            return scanMarkupLine(line, state: &state)
        default:
            return scanCodeLine(line, language: language, state: &state)
        }
    }

    private static func scanCodeLine(_ line: String, language: Language, state: inout ScannerState) -> [TokenSpan] {
        let bytes = Array(line.utf8)
        let n = bytes.count
        var i = 0
        var spans: [TokenSpan] = []

        let supportsSlashComments = language != .python && language != .shell && language != .sql
        let supportsHashComments = language == .python || language == .shell
        let supportsDashComments = language == .sql
        let supportsNestedBlockComments = language == .swift || language == .rust
        let supportsBacktickTemplates = language == .typescript || language == .go
        let supportsSingleQuotedStrings = language == .typescript || language == .python || language == .shell || language == .sql || language == .css
        let keywords = keywordSet(for: language)

        while i < n {
            // Continue multi-line block comment
            if state.blockCommentDepth > 0 {
                let start = i
                while i < n && state.blockCommentDepth > 0 {
                    if supportsNestedBlockComments && i + 1 < n && bytes[i] == 47 && bytes[i + 1] == 42 {
                        state.blockCommentDepth += 1
                        i += 2
                    } else if i + 1 < n && bytes[i] == 42 && bytes[i + 1] == 47 {
                        state.blockCommentDepth -= 1
                        i += 2
                    } else {
                        i += 1
                    }
                }
                spans.append(TokenSpan(start: start, end: i, kind: .comment))
                continue
            }

            // Continue multi-line string (""" / ''' / `)
            if state.multiQuoteChar != 0 {
                let start = i
                let q = state.multiQuoteChar
                if q == 96 { // backtick template
                    while i < n {
                        if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                        if bytes[i] == 96 { i += 1; state.multiQuoteChar = 0; break }
                        i += 1
                    }
                } else {
                    while i < n {
                        if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                        if i + 2 < n && bytes[i] == q && bytes[i + 1] == q && bytes[i + 2] == q {
                            i += 3
                            state.multiQuoteChar = 0
                            break
                        }
                        i += 1
                    }
                }
                spans.append(TokenSpan(start: start, end: i, kind: .string))
                continue
            }

            let b = bytes[i]

            // Whitespace skip
            if b == 32 || b == 9 {
                i += 1
                continue
            }

            // Comments: // and /* */
            if supportsSlashComments && b == 47 && i + 1 < n {
                if bytes[i + 1] == 47 {
                    spans.append(TokenSpan(start: i, end: n, kind: .comment))
                    break
                } else if bytes[i + 1] == 42 {
                    let start = i
                    i += 2
                    state.blockCommentDepth = 1
                    while i < n && state.blockCommentDepth > 0 {
                        if supportsNestedBlockComments && i + 1 < n && bytes[i] == 47 && bytes[i + 1] == 42 {
                            state.blockCommentDepth += 1
                            i += 2
                        } else if i + 1 < n && bytes[i] == 42 && bytes[i + 1] == 47 {
                            state.blockCommentDepth -= 1
                            i += 2
                        } else {
                            i += 1
                        }
                    }
                    spans.append(TokenSpan(start: start, end: i, kind: .comment))
                    continue
                }
            }

            // Comments: # (Python, Shell) or directives (#if, #include)
            if b == 35 { // '#'
                if supportsHashComments {
                    spans.append(TokenSpan(start: i, end: n, kind: .comment))
                    break
                } else if language == .css {
                    // Hex color or ID selector
                    let start = i
                    i += 1
                    while i < n && isIdentCont(bytes[i]) { i += 1 }
                    spans.append(TokenSpan(start: start, end: i, kind: .number))
                    continue
                } else if language == .swift || language == .cFamily || language == .rust {
                    let start = i
                    i += 1
                    while i < n && (isIdentCont(bytes[i]) || bytes[i] == 91) {
                        if bytes[i] == 91 { break }
                        i += 1
                    }
                    if i > start + 1 {
                        spans.append(TokenSpan(start: start, end: i, kind: .attribute))
                        continue
                    }
                }
            }

            // SQL -- line comment
            if supportsDashComments && b == 45 && i + 1 < n && bytes[i + 1] == 45 {
                spans.append(TokenSpan(start: i, end: n, kind: .comment))
                break
            }

            // Attributes / decorators (@MainActor, @State, @media)
            if b == 64 && i + 1 < n && isIdentStart(bytes[i + 1]) {
                let start = i
                i += 1
                while i < n && isIdentCont(bytes[i]) { i += 1 }
                spans.append(TokenSpan(start: start, end: i, kind: .attribute))
                continue
            }

            // Shell variables ($FOO / ${FOO})
            if language == .shell && b == 36 && i + 1 < n {
                let start = i
                i += 1
                if bytes[i] == 123 { // '{'
                    while i < n && bytes[i] != 125 { i += 1 }
                    if i < n { i += 1 }
                } else {
                    while i < n && isIdentCont(bytes[i]) { i += 1 }
                }
                spans.append(TokenSpan(start: start, end: i, kind: .property))
                continue
            }

            // Strings: "...", '...', `...`, """..."""
            if b == 34 || (b == 39 && supportsSingleQuotedStrings) || (b == 96 && supportsBacktickTemplates) {
                let start = i
                let quote = b
                if quote != 96 && i + 2 < n && bytes[i + 1] == quote && bytes[i + 2] == quote {
                    i += 3
                    state.multiQuoteChar = quote
                    while i < n {
                        if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                        if i + 2 < n && bytes[i] == quote && bytes[i + 1] == quote && bytes[i + 2] == quote {
                            i += 3
                            state.multiQuoteChar = 0
                            break
                        }
                        i += 1
                    }
                    spans.append(TokenSpan(start: start, end: i, kind: .string))
                    continue
                }
                i += 1
                var closed = false
                while i < n {
                    if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                    if bytes[i] == quote {
                        i += 1
                        closed = true
                        break
                    }
                    i += 1
                }
                if !closed && quote == 96 {
                    state.multiQuoteChar = 96
                }
                spans.append(TokenSpan(start: start, end: i, kind: .string))
                continue
            }

            // Numbers (0x..., 0b..., floats, underscore separators)
            if isDigit(b) {
                let start = i
                if b == 48 && i + 1 < n && (bytes[i + 1] == 120 || bytes[i + 1] == 88 || bytes[i + 1] == 98 || bytes[i + 1] == 66) {
                    i += 2
                    while i < n && (isHexDigit(bytes[i]) || bytes[i] == 95) { i += 1 }
                } else {
                    while i < n && (isDigit(bytes[i]) || bytes[i] == 95) { i += 1 }
                    if i + 1 < n && bytes[i] == 46 && isDigit(bytes[i + 1]) {
                        i += 1
                        while i < n && (isDigit(bytes[i]) || bytes[i] == 95) { i += 1 }
                    }
                    if i < n && (bytes[i] == 101 || bytes[i] == 69) {
                        var j = i + 1
                        if j < n && (bytes[j] == 43 || bytes[j] == 45) { j += 1 }
                        if j < n && isDigit(bytes[j]) {
                            i = j
                            while i < n && (isDigit(bytes[i]) || bytes[i] == 95) { i += 1 }
                        }
                    }
                }
                // CSS unit suffix (px, rem, em, %, vh)
                if language == .css {
                    while i < n && (isAsciiLetter(bytes[i]) || bytes[i] == 37) { i += 1 }
                }
                spans.append(TokenSpan(start: start, end: i, kind: .number))
                continue
            }

            // Identifiers, keywords, types, functions, member properties
            if isIdentStart(bytes[i]) {
                let start = i
                let precededByDot = start > 0 && bytes[start - 1] == 46
                while i < n && isIdentCont(bytes[i]) { i += 1 }
                let word = String(decoding: bytes[start..<i], as: UTF8.self)
                let lookup = language == .sql ? word.uppercased() : word

                if !precededByDot && keywords.contains(lookup) {
                    spans.append(TokenSpan(start: start, end: i, kind: .keyword))
                } else if !precededByDot && (lookup == "true" || lookup == "false" || lookup == "nil" || lookup == "null" || lookup == "None" || lookup == "True" || lookup == "False" || lookup == "undefined" || lookup == "NaN") {
                    spans.append(TokenSpan(start: start, end: i, kind: .number))
                } else if language == .css && i < n && bytes[i] == 58 { // CSS property:
                    spans.append(TokenSpan(start: start, end: i, kind: .property))
                } else {
                    // Peek past spaces to see if this is a function call `foo(`
                    var peek = i
                    while peek < n && bytes[peek] == 32 { peek += 1 }
                    let isCall = peek < n && bytes[peek] == 40 // '('
                    let first = bytes[start]
                    if first >= 65 && first <= 90 && !isCall {
                        spans.append(TokenSpan(start: start, end: i, kind: .type))
                    } else if isCall {
                        spans.append(TokenSpan(start: start, end: i, kind: .function))
                    } else if precededByDot {
                        spans.append(TokenSpan(start: start, end: i, kind: .property))
                    }
                }
                continue
            }

            i += 1
        }

        return spans
    }

    private static func scanJSONLine(_ line: String) -> [TokenSpan] {
        let bytes = Array(line.utf8)
        let n = bytes.count
        var i = 0
        var spans: [TokenSpan] = []

        while i < n {
            let b = bytes[i]
            if b == 47 && i + 1 < n && bytes[i + 1] == 47 {
                spans.append(TokenSpan(start: i, end: n, kind: .comment))
                break
            }
            if b == 34 { // '"'
                let start = i
                i += 1
                while i < n {
                    if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                    if bytes[i] == 34 { i += 1; break }
                    i += 1
                }
                var peek = i
                while peek < n && (bytes[peek] == 32 || bytes[peek] == 9) { peek += 1 }
                let isKey = peek < n && bytes[peek] == 58 // ':'
                spans.append(TokenSpan(start: start, end: i, kind: isKey ? .function : .string))
                continue
            }
            if isDigit(b) || (b == 45 && i + 1 < n && isDigit(bytes[i + 1])) {
                let start = i
                i += 1
                while i < n && (isDigit(bytes[i]) || bytes[i] == 46 || bytes[i] == 101 || bytes[i] == 69 || bytes[i] == 43 || bytes[i] == 45) {
                    i += 1
                }
                spans.append(TokenSpan(start: start, end: i, kind: .number))
                continue
            }
            if isAsciiLetter(b) {
                let start = i
                while i < n && isAsciiLetter(bytes[i]) { i += 1 }
                let word = String(decoding: bytes[start..<i], as: UTF8.self)
                if word == "true" || word == "false" || word == "null" {
                    spans.append(TokenSpan(start: start, end: i, kind: .keyword))
                }
                continue
            }
            i += 1
        }
        return spans
    }

    private static func scanYAMLLine(_ line: String) -> [TokenSpan] {
        let bytes = Array(line.utf8)
        let n = bytes.count
        var i = 0
        var spans: [TokenSpan] = []

        while i < n && (bytes[i] == 32 || bytes[i] == 9) { i += 1 }
        if i >= n { return spans }

        if bytes[i] == 35 { // '#'
            return [TokenSpan(start: i, end: n, kind: .comment)]
        }
        // TOML [section]
        if bytes[i] == 91 {
            let start = i
            while i < n && bytes[i] != 93 { i += 1 }
            if i < n { i += 1 }
            spans.append(TokenSpan(start: start, end: i, kind: .type))
            return spans
        }

        // Skip leading list dash `- `
        if bytes[i] == 45 && i + 1 < n && bytes[i + 1] == 32 {
            i += 2
            while i < n && bytes[i] == 32 { i += 1 }
        }

        // Check for key: or key =
        let keyStart = i
        var scan = i
        while scan < n && bytes[scan] != 58 && bytes[scan] != 61 && bytes[scan] != 35 && bytes[scan] != 34 && bytes[scan] != 39 {
            scan += 1
        }
        if scan > keyStart && scan < n && (bytes[scan] == 58 || bytes[scan] == 61) {
            var keyEnd = scan
            while keyEnd > keyStart && bytes[keyEnd - 1] == 32 { keyEnd -= 1 }
            spans.append(TokenSpan(start: keyStart, end: keyEnd, kind: .function))
            i = scan + 1
        }

        // Value portion
        while i < n {
            let b = bytes[i]
            if b == 35 && (i == 0 || bytes[i - 1] == 32) {
                spans.append(TokenSpan(start: i, end: n, kind: .comment))
                break
            }
            if b == 34 || b == 39 {
                let start = i
                let q = b
                i += 1
                while i < n {
                    if bytes[i] == 92 && i + 1 < n { i += 2; continue }
                    if bytes[i] == q { i += 1; break }
                    i += 1
                }
                spans.append(TokenSpan(start: start, end: i, kind: .string))
                continue
            }
            if isDigit(b) {
                let start = i
                while i < n && (isDigit(bytes[i]) || bytes[i] == 46 || bytes[i] == 95) { i += 1 }
                spans.append(TokenSpan(start: start, end: i, kind: .number))
                continue
            }
            if isAsciiLetter(b) {
                let start = i
                while i < n && (isIdentCont(bytes[i]) || bytes[i] == 45) { i += 1 }
                let word = String(decoding: bytes[start..<i], as: UTF8.self).lowercased()
                if word == "true" || word == "false" || word == "null" || word == "yes" || word == "no" {
                    spans.append(TokenSpan(start: start, end: i, kind: .keyword))
                }
                continue
            }
            i += 1
        }
        return spans
    }

    private static func scanMarkupLine(_ line: String, state: inout ScannerState) -> [TokenSpan] {
        let bytes = Array(line.utf8)
        let n = bytes.count
        var i = 0
        var spans: [TokenSpan] = []

        while i < n {
            if state.inHtmlComment {
                let start = i
                while i < n {
                    if i + 2 < n && bytes[i] == 45 && bytes[i + 1] == 45 && bytes[i + 2] == 62 {
                        i += 3
                        state.inHtmlComment = false
                        break
                    }
                    i += 1
                }
                spans.append(TokenSpan(start: start, end: i, kind: .comment))
                continue
            }
            if bytes[i] == 60 { // '<'
                if i + 3 < n && bytes[i + 1] == 33 && bytes[i + 2] == 45 && bytes[i + 3] == 45 {
                    let start = i
                    i += 4
                    state.inHtmlComment = true
                    while i < n {
                        if i + 2 < n && bytes[i] == 45 && bytes[i + 1] == 45 && bytes[i + 2] == 62 {
                            i += 3
                            state.inHtmlComment = false
                            break
                        }
                        i += 1
                    }
                    spans.append(TokenSpan(start: start, end: i, kind: .comment))
                    continue
                }
                // Tag name
                i += 1
                if i < n && (bytes[i] == 47 || bytes[i] == 63 || bytes[i] == 33) { i += 1 }
                let tagStart = i
                while i < n && (isIdentCont(bytes[i]) || bytes[i] == 45 || bytes[i] == 58) { i += 1 }
                if i > tagStart {
                    spans.append(TokenSpan(start: tagStart, end: i, kind: .keyword))
                }
                // Attributes inside tag
                while i < n && bytes[i] != 62 {
                    if bytes[i] == 34 || bytes[i] == 39 {
                        let s = i
                        let q = bytes[i]
                        i += 1
                        while i < n && bytes[i] != q { i += 1 }
                        if i < n { i += 1 }
                        spans.append(TokenSpan(start: s, end: i, kind: .string))
                    } else if isIdentStart(bytes[i]) {
                        let s = i
                        while i < n && (isIdentCont(bytes[i]) || bytes[i] == 45 || bytes[i] == 58) { i += 1 }
                        spans.append(TokenSpan(start: s, end: i, kind: .attribute))
                    } else {
                        i += 1
                    }
                }
                if i < n { i += 1 }
                continue
            }
            i += 1
        }
        return spans
    }

    private static func scanMarkdownLine(_ line: String) -> [TokenSpan] {
        let bytes = Array(line.utf8)
        let n = bytes.count
        var i = 0
        while i < n && bytes[i] == 32 { i += 1 }
        if i >= n { return [] }
        if bytes[i] == 35 { // '#' heading
            return [TokenSpan(start: i, end: n, kind: .function)]
        }
        if bytes[i] == 96 && i + 2 < n && bytes[i + 1] == 96 && bytes[i + 2] == 96 {
            return [TokenSpan(start: i, end: n, kind: .attribute)]
        }
        if bytes[i] == 62 { // '>' blockquote
            return [TokenSpan(start: i, end: n, kind: .comment)]
        }
        var spans: [TokenSpan] = []
        while i < n {
            if bytes[i] == 96 {
                let s = i
                i += 1
                while i < n && bytes[i] != 96 { i += 1 }
                if i < n { i += 1 }
                spans.append(TokenSpan(start: s, end: i, kind: .string))
            } else {
                i += 1
            }
        }
        return spans
    }

    @inline(__always) private static func isDigit(_ b: UInt8) -> Bool { b >= 48 && b <= 57 }
    @inline(__always) private static func isAsciiLetter(_ b: UInt8) -> Bool {
        (b >= 65 && b <= 90) || (b >= 97 && b <= 122)
    }
    @inline(__always) private static func isIdentStart(_ b: UInt8) -> Bool { isAsciiLetter(b) || b == 95 }
    @inline(__always) private static func isIdentCont(_ b: UInt8) -> Bool { isIdentStart(b) || isDigit(b) }
    @inline(__always) private static func isHexDigit(_ b: UInt8) -> Bool {
        isDigit(b) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102)
    }

    private static func keywordSet(for language: Language) -> Set<String> {
        switch language {
        case .swift:
            return [
                "actor", "any", "as", "associatedtype", "async", "await", "break", "case", "catch",
                "class", "continue", "default", "defer", "deinit", "do", "else", "enum", "extension",
                "fallthrough", "fileprivate", "for", "func", "get", "guard", "if", "import", "in",
                "indirect", "init", "inout", "internal", "is", "isolated", "let", "mutating",
                "nonisolated", "open", "operator", "override", "package", "private", "protocol",
                "public", "repeat", "required", "rethrows", "return", "self", "Self", "set", "some",
                "static", "struct", "subscript", "super", "switch", "throw", "throws", "try",
                "typealias", "unowned", "var", "weak", "where", "while",
            ]
        case .typescript:
            return [
                "abstract", "as", "async", "await", "break", "case", "catch", "class", "const",
                "continue", "debugger", "declare", "default", "delete", "do", "else", "enum",
                "export", "extends", "finally", "for", "from", "function", "get", "if", "implements",
                "import", "in", "infer", "instanceof", "interface", "is", "keyof", "let", "module",
                "namespace", "never", "new", "of", "override", "private", "protected", "public",
                "readonly", "return", "satisfies", "set", "static", "super", "switch", "this",
                "throw", "try", "type", "typeof", "unknown", "var", "void", "while", "with", "yield",
            ]
        case .python:
            return [
                "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
                "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
                "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "self",
                "try", "while", "with", "yield",
            ]
        case .rust:
            return [
                "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
                "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
                "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait",
                "type", "unsafe", "use", "where", "while",
            ]
        case .go:
            return [
                "break", "case", "chan", "const", "continue", "default", "defer", "else",
                "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map",
                "package", "range", "return", "select", "struct", "switch", "type", "var",
            ]
        case .cFamily:
            return [
                "abstract", "auto", "bool", "break", "case", "catch", "char", "class", "const",
                "constexpr", "continue", "default", "delete", "do", "double", "else", "enum",
                "explicit", "extern", "final", "float", "for", "friend", "fun", "goto", "if",
                "implements", "import", "inline", "int", "interface", "internal", "long", "namespace",
                "new", "noexcept", "nullptr", "object", "operator", "override", "package", "private",
                "protected", "public", "return", "short", "signed", "sizeof", "static", "struct",
                "super", "switch", "template", "this", "throw", "throws", "try", "typedef",
                "typename", "union", "unsigned", "using", "val", "var", "virtual", "void", "volatile",
                "when", "while",
            ]
        case .shell:
            return [
                "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function",
                "if", "in", "local", "readonly", "return", "set", "shift", "then", "unset", "until",
                "while",
            ]
        case .sql:
            return [
                "ADD", "ALL", "ALTER", "AND", "AS", "ASC", "BEGIN", "BETWEEN", "BY", "CASE",
                "COMMIT", "CREATE", "DELETE", "DESC", "DISTINCT", "DROP", "ELSE", "END", "EXISTS",
                "FROM", "GROUP", "HAVING", "IN", "INDEX", "INNER", "INSERT", "INTO", "IS", "JOIN",
                "LEFT", "LIMIT", "NOT", "NULL", "OFFSET", "ON", "OR", "ORDER", "OUTER", "PRIMARY",
                "REFERENCES", "RIGHT", "ROLLBACK", "SELECT", "SET", "TABLE", "THEN", "UNION",
                "UNIQUE", "UPDATE", "VALUES", "VIEW", "WHEN", "WHERE", "WITH",
            ]
        case .css:
            return ["important", "from", "to", "and", "not", "only", "or"]
        default:
            return []
        }
    }
}

// MARK: - Markdown Inline Images & Carousels

public enum SHMarkdownResolvedMedia: Equatable, Sendable {
    case localPath(String)
    case remoteURL(URL)
}

public enum SHMarkdownMediaResolver {
    nonisolated public static func resolve(_ rawSource: String, baseDirectory: String? = nil) -> SHMarkdownResolvedMedia? {
        let trimmed = rawSource.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            guard let url = URL(string: trimmed) else { return nil }
            return .remoteURL(url)
        }
        if lower.hasPrefix("file://") {
            if let url = URL(string: trimmed), !url.path.isEmpty {
                return .localPath(url.path)
            }
            let stripped = String(trimmed.dropFirst("file://".count))
            let decoded = stripped.removingPercentEncoding ?? stripped
            return decoded.isEmpty ? nil : .localPath(decoded)
        }
        if lower.hasPrefix("sandbox:") {
            var stripped = String(trimmed.dropFirst("sandbox:".count))
            if stripped.hasPrefix("//") {
                stripped = String(stripped.dropFirst(2))
            }
            let decoded = stripped.removingPercentEncoding ?? stripped
            guard !decoded.isEmpty else { return nil }
            if decoded.hasPrefix("/") || decoded.hasPrefix("~/") {
                return .localPath(decoded)
            }
            return .localPath("/\(decoded)")
        }
        let decoded = trimmed.removingPercentEncoding ?? trimmed
        if decoded.hasPrefix("/") || decoded.hasPrefix("~/") {
            return .localPath(decoded)
        }
        if let base = baseDirectory, !base.isEmpty {
            let joined = (base as NSString).appendingPathComponent(decoded)
            return .localPath((joined as NSString).standardizingPath)
        }
        return .localPath(decoded)
    }
}

public struct SHMarkdownMediaContext: Sendable {
    public var baseDirectory: String?
    public var loadImageData: (@MainActor @Sendable (_ path: String, _ maxWidth: Int?) async -> Data?)?
    public var onOpenImage: (@MainActor @Sendable (_ path: String, _ caption: String?) -> Void)?
    public var loadEmbedHTML: (@MainActor @Sendable (_ path: String) async throws -> String)?
    public var onOpenEmbed: (@MainActor @Sendable (_ path: String) -> Void)?

    public init(
        baseDirectory: String? = nil,
        loadImageData: (@MainActor @Sendable (_ path: String, _ maxWidth: Int?) async -> Data?)? = nil,
        onOpenImage: (@MainActor @Sendable (_ path: String, _ caption: String?) -> Void)? = nil,
        loadEmbedHTML: (@MainActor @Sendable (_ path: String) async throws -> String)? = nil,
        onOpenEmbed: (@MainActor @Sendable (_ path: String) -> Void)? = nil
    ) {
        self.baseDirectory = baseDirectory
        self.loadImageData = loadImageData
        self.onOpenImage = onOpenImage
        self.loadEmbedHTML = loadEmbedHTML
        self.onOpenEmbed = onOpenEmbed
    }
}

private struct SHMarkdownMediaContextKey: EnvironmentKey {
    static let defaultValue = SHMarkdownMediaContext()
}

public extension EnvironmentValues {
    var shMarkdownMedia: SHMarkdownMediaContext {
        get { self[SHMarkdownMediaContextKey.self] }
        set { self[SHMarkdownMediaContextKey.self] = newValue }
    }
}

public enum SHSVGDataSupport {
    nonisolated private static let viewBoxRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"viewBox\s*=\s*["']\s*[-+]?\d*\.?\d+[\s,]+[-+]?\d*\.?\d+[\s,]+(\d*\.?\d+)[\s,]+(\d*\.?\d+)\s*["']"#,
        options: [.caseInsensitive]
    )
    nonisolated private static let widthRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"<svg\b[^>]*\bwidth\s*=\s*["']\s*(\d*\.?\d+)(?:px)?\s*["']"#,
        options: [.caseInsensitive, .dotMatchesLineSeparators]
    )
    nonisolated private static let heightRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"<svg\b[^>]*\bheight\s*=\s*["']\s*(\d*\.?\d+)(?:px)?\s*["']"#,
        options: [.caseInsensitive, .dotMatchesLineSeparators]
    )

    nonisolated public static func isSVGData(_ data: Data) -> Bool {
        guard !data.isEmpty else { return false }
        let prefix = String(decoding: data.prefix(512), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if prefix.hasPrefix("<svg") { return true }
        if prefix.hasPrefix("<?xml") || prefix.hasPrefix("<!--") || prefix.hasPrefix("<!doctype svg") {
            return prefix.contains("<svg")
        }
        return false
    }

    nonisolated public static func aspectRatio(for svgData: Data) -> CGFloat? {
        let head = String(decoding: svgData.prefix(2048), as: UTF8.self)
        let range = NSRange(head.startIndex..<head.endIndex, in: head)
        if let match = viewBoxRegex?.firstMatch(in: head, options: [], range: range),
           match.numberOfRanges >= 3,
           let wRange = Range(match.range(at: 1), in: head),
           let hRange = Range(match.range(at: 2), in: head),
           let w = Double(head[wRange]),
           let h = Double(head[hRange]),
           w > 0, h > 0 {
            return CGFloat(min(max(w / h, 0.4), 4.0))
        }
        if let wMatch = widthRegex?.firstMatch(in: head, options: [], range: range),
           let hMatch = heightRegex?.firstMatch(in: head, options: [], range: range),
           let wRange = Range(wMatch.range(at: 1), in: head),
           let hRange = Range(hMatch.range(at: 1), in: head),
           let w = Double(head[wRange]),
           let h = Double(head[hRange]),
           w > 0, h > 0 {
            return CGFloat(min(max(w / h, 0.4), 4.0))
        }
        return nil
    }

    nonisolated public static func inlineHTML(svgData: Data) -> String {
        let base64 = svgData.base64EncodedString()
        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
        <style>
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            height: 100%;
            background: transparent;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
          }
          img {
            display: block;
            width: 100%;
            height: 100%;
            object-fit: contain;
          }
        </style>
        </head>
        <body>
          <img src="data:image/svg+xml;base64,\(base64)" alt="" />
        </body>
        </html>
        """
    }
}

#if canImport(UIKit) && canImport(WebKit)
private struct SHInlineSVGWebView: UIViewRepresentable {
    let svgData: Data

    final class Coordinator {
        var lastDataHash: Int?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.isUserInteractionEnabled = false
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let hash = svgData.hashValue
        guard context.coordinator.lastDataHash != hash else { return }
        context.coordinator.lastDataHash = hash
        webView.loadHTMLString(SHSVGDataSupport.inlineHTML(svgData: svgData), baseURL: nil)
    }
}
#endif

private struct SHMarkdownImageView: View {
    let alt: String
    let source: String
    @Environment(\.shMarkdownMedia) private var media

    #if canImport(UIKit)
    @State private var loadedImage: UIImage? = nil
    #endif
    @State private var loadedSVGData: Data? = nil
    @State private var isLoading: Bool = false
    @State private var didFail: Bool = false
    @State private var reloadNonce: Int = 0

    private var resolved: SHMarkdownResolvedMedia? {
        SHMarkdownMediaResolver.resolve(source, baseDirectory: media.baseDirectory)
    }

    private var cacheKey: String {
        switch resolved {
        case .localPath(let p): return p
        case .remoteURL(let u): return u.absoluteString
        case nil: return source
        }
    }

    private var localPathForTap: String? {
        if case .localPath(let p) = resolved { return p }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: SHSpacing.xs + 2) {
            imageSurface
            if !alt.isEmpty {
                Text(alt)
                    .font(SHTypography.micro)
                    .foregroundStyle(SHColor.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 2)
            }
        }
        .task(id: "\(cacheKey)|\(reloadNonce)") {
            await loadIfNeeded()
        }
    }

    @ViewBuilder
    private var imageSurface: some View {
        #if canImport(UIKit)
        let displayImage = SHMediaImageCache.shared.image(for: cacheKey) ?? loadedImage
        let isVideoTarget = localPathForTap.map { LightboxPayload.isVideoPath($0) } ?? false
        if let displayImage {
            Button {
                if let path = localPathForTap {
                    media.onOpenImage?(path, alt.isEmpty ? nil : alt)
                }
            } label: {
                ZStack {
                    SHColor.surfaceCode
                    Image(uiImage: displayImage)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 360)
                    if isVideoTarget {
                        Circle()
                            .fill(.ultraThinMaterial)
                            .frame(width: 54, height: 54)
                            .overlay(
                                Image(systemName: "play.fill")
                                    .font(.system(size: 22, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .offset(x: 2)
                            )
                            .shadow(color: Color.black.opacity(0.45), radius: 10, y: 3)
                    }
                }
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                        .stroke(SHColor.lineHairline, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .disabled(localPathForTap == nil)
            .accessibilityLabel(alt.isEmpty ? (isVideoTarget ? "Play video" : "Open image preview") : alt)
        } else if let svgData = loadedSVGData {
            #if canImport(WebKit)
            let aspect = SHSVGDataSupport.aspectRatio(for: svgData) ?? (16.0 / 9.0)
            Button {
                if let path = localPathForTap {
                    media.onOpenImage?(path, alt.isEmpty ? nil : alt)
                }
            } label: {
                ZStack {
                    SHColor.surfaceCode
                    SHInlineSVGWebView(svgData: svgData)
                        .aspectRatio(aspect, contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: 360)
                }
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                        .stroke(SHColor.lineHairline, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .disabled(localPathForTap == nil)
            .accessibilityLabel(alt.isEmpty ? "Open SVG preview" : alt)
            #else
            EmptyView()
            #endif
        } else if didFail {
            Button {
                if isVideoTarget, let path = localPathForTap {
                    media.onOpenImage?(path, alt.isEmpty ? nil : alt)
                } else {
                    didFail = false
                    reloadNonce += 1
                }
            } label: {
                HStack(spacing: SHSpacing.sm) {
                    Image(systemName: isVideoTarget ? "play.rectangle.fill" : "arrow.clockwise")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(isVideoTarget ? SHColor.accentInfo : SHColor.inkMuted)
                    Text(
                        isVideoTarget
                            ? (alt.isEmpty ? (cacheKey as NSString).lastPathComponent : alt)
                            : "\((cacheKey as NSString).lastPathComponent) · Tap to retry"
                    )
                    .font(SHTypography.micro)
                    .foregroundStyle(isVideoTarget ? SHColor.inkPrimary : SHColor.inkMuted)
                    .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, SHSpacing.md)
                .padding(.vertical, SHSpacing.sm + 2)
                .background(SHColor.surfaceCode, in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                        .stroke(SHColor.lineHairline, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .disabled(isVideoTarget && localPathForTap == nil)
        } else {
            ZStack {
                SHColor.surfaceCode
                ProgressView()
                    .tint(SHColor.inkMuted)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 180)
            .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                    .stroke(SHColor.lineHairline, lineWidth: 1)
            )
        }
        #else
        EmptyView()
        #endif
    }

    @MainActor
    private func loadIfNeeded() async {
        #if canImport(UIKit)
        let hadCached: Bool
        if let cached = SHMediaImageCache.shared.image(for: cacheKey) {
            loadedImage = cached
            loadedSVGData = nil
            didFail = false
            hadCached = true
        } else {
            hadCached = false
        }
        guard let resolved else {
            if !hadCached { didFail = true }
            return
        }
        if !hadCached {
            isLoading = true
            didFail = false
        }
        defer { isLoading = false }
        let retryDelays: [Double] = hadCached ? [0] : [0, 1.5, 4.0]
        switch resolved {
        case .localPath(let path):
            guard let loader = media.loadImageData else {
                if !hadCached { didFail = true }
                return
            }
            for delay in retryDelays {
                if delay > 0 {
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                }
                if Task.isCancelled { return }
                // Always revalidate local host files via ETag/If-None-Match even when cached
                // so images regenerated at the same filename update in place without flashing.
                if let data = await loader(path, 1200) {
                    if let img = UIImage(data: data) {
                        if !hadCached || SHMediaImageCache.shared.image(for: path) == nil {
                            SHMediaImageCache.shared.store(img, for: path)
                        }
                        loadedImage = img
                        loadedSVGData = nil
                        didFail = false
                        return
                    } else if SHSVGDataSupport.isSVGData(data) {
                        loadedSVGData = data
                        didFail = false
                        return
                    }
                }
            }
            if !hadCached {
                didFail = true
            }
        case .remoteURL(let url):
            guard !hadCached else { return }
            for delay in retryDelays {
                if delay > 0 {
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                }
                if Task.isCancelled { return }
                if let (data, _) = try? await URLSession.shared.data(from: url) {
                    if let img = UIImage(data: data) {
                        SHMediaImageCache.shared.store(img, for: url.absoluteString)
                        loadedImage = img
                        loadedSVGData = nil
                        didFail = false
                        return
                    } else if SHSVGDataSupport.isSVGData(data) {
                        loadedSVGData = data
                        didFail = false
                        return
                    }
                }
            }
            didFail = true
        }
        #endif
    }
}

private struct SHMarkdownCarouselView: View {
    let slides: [[SHMarkdownBlock]]
    @State private var activeSlide: Int? = 0

    var body: some View {
        VStack(alignment: .leading, spacing: SHSpacing.sm) {
            if slides.count > 1 {
                HStack(spacing: SHSpacing.xs) {
                    Image(systemName: "photo.on.rectangle.angled")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(SHColor.inkMuted)
                    Text("\((activeSlide ?? 0) + 1) / \(slides.count)")
                        .font(SHTypography.micro.monospacedDigit().weight(.medium))
                        .foregroundStyle(SHColor.inkSecondary)
                    Spacer()
                    Text("Swipe slides · Tap to zoom")
                        .font(SHTypography.micro)
                        .foregroundStyle(SHColor.inkFaint)
                }
                .padding(.horizontal, 2)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: SHSpacing.sm) {
                    ForEach(Array(slides.enumerated()), id: \.offset) { idx, slideBlocks in
                        SHMarkdownBlockListView(blocks: slideBlocks, isUserBubble: false)
                            .padding(SHSpacing.sm)
                            .background(
                                SHColor.surfaceRaised,
                                in: RoundedRectangle(cornerRadius: SHRadius.xl, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: SHRadius.xl, style: .continuous)
                                    .stroke(SHColor.lineHairline, lineWidth: 1)
                            )
                            .containerRelativeFrame(.horizontal) { width, _ in
                                max(240, width - (slides.count > 1 ? 26 : 0))
                            }
                            .id(idx)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $activeSlide)
        }
        .padding(.vertical, 2)
    }
}
