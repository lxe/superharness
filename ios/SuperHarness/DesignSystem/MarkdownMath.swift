import Foundation
#if canImport(UIKit)
import UIKit
import SwiftMath
#endif

/// One piece of LaTeX math found in chat text, with the exact source it came from.
public struct SHMathSpan: Equatable, Sendable {
    public let tex: String
    public let raw: String
    public let display: Bool
}

/// Finds LaTeX math in chat text with the same rules as the desktop app (`format.ts`):
/// `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` display. `$…$` follows Pandoc's rule so dollar
/// amounts stay text (no space just inside the dollars, closing `$` not followed by a digit), and
/// the closing `$` may not be followed by a letter either, which keeps `$HOME/$USER` literal.
/// Code spans are skipped.
public enum SHMathScanner {
    /// Private-use characters that stand in for math while the rest of the line goes through
    /// the Markdown parser; one per span, in order.
    static let placeholderBase: UInt32 = 0xE000
    static let maxSpans = 1024

    public enum Piece: Equatable {
        case text(String)
        case math(SHMathSpan)
    }

    /// Splits `raw` into text and math pieces. Returns a single `.text` when there's no math.
    public static func split(_ raw: String) -> [Piece] {
        guard raw.contains("$") || raw.contains("\\(") || raw.contains("\\[") else { return [.text(raw)] }
        let chars = Array(raw)
        var pieces: [Piece] = []
        var text = ""
        var i = 0
        func flush() {
            if !text.isEmpty { pieces.append(.text(text)); text = "" }
        }
        while i < chars.count {
            let c = chars[i]
            if c == "`" {
                // Code span: copy through the matching run of the same number of backticks.
                var n = 0
                while i + n < chars.count, chars[i + n] == "`" { n += 1 }
                var j = i + n
                var closeAt: Int? = nil
                while j < chars.count {
                    if chars[j] == "`" {
                        var m = 0
                        while j + m < chars.count, chars[j + m] == "`" { m += 1 }
                        if m == n { closeAt = j; break }
                        j += m
                    } else {
                        j += 1
                    }
                }
                let end = closeAt.map { $0 + n } ?? (i + n)
                text += String(chars[i..<end])
                i = end
                continue
            }
            if c == "\\", i + 1 < chars.count {
                let next = chars[i + 1]
                if next == "(" || next == "[" {
                    let close: [Character] = next == "(" ? ["\\", ")"] : ["\\", "]"]
                    if let end = find(close, in: chars, from: i + 2) {
                        let tex = String(chars[(i + 2)..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !tex.isEmpty {
                            flush()
                            pieces.append(.math(SHMathSpan(tex: tex, raw: String(chars[i..<(end + 2)]), display: next == "[")))
                            i = end + 2
                            continue
                        }
                    }
                }
                // Any other backslash escape (including `\$`) is copied as is.
                text += String(chars[i...(i + 1)])
                i += 2
                continue
            }
            if c == "$" {
                if i + 1 < chars.count, chars[i + 1] == "$" {
                    if let end = find(["$", "$"], in: chars, from: i + 2) {
                        let tex = String(chars[(i + 2)..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !tex.isEmpty {
                            flush()
                            pieces.append(.math(SHMathSpan(tex: tex, raw: String(chars[i..<(end + 2)]), display: true)))
                            i = end + 2
                            continue
                        }
                    }
                    text += "$$"
                    i += 2
                    continue
                }
                if let end = inlineDollarEnd(chars, open: i) {
                    flush()
                    let tex = String(chars[(i + 1)..<end])
                    pieces.append(.math(SHMathSpan(tex: tex, raw: String(chars[i...end]), display: false)))
                    i = end + 1
                    continue
                }
            }
            text.append(c)
            i += 1
        }
        flush()
        return pieces.isEmpty ? [.text("")] : pieces
    }

    /// Index of the closing `$` for an inline `$…$` opened at `open`, or nil.
    private static func inlineDollarEnd(_ chars: [Character], open: Int) -> Int? {
        let first = open + 1
        guard first < chars.count, !chars[first].isWhitespace, chars[first] != "$" else { return nil }
        var j = first
        while j < chars.count {
            let ch = chars[j]
            if ch == "\n" { return nil }
            if ch == "\\" { j += 2; continue }
            if ch == "$" {
                guard j > first, !chars[j - 1].isWhitespace else { return nil }
                if j + 1 < chars.count {
                    let after = chars[j + 1]
                    if after == "$" || after.isLetter || after.isNumber || after == "_" { return nil }
                }
                return j
            }
            j += 1
        }
        return nil
    }

    private static func find(_ needle: [Character], in chars: [Character], from: Int) -> Int? {
        guard needle.count == 2, from < chars.count else { return nil }
        var j = from
        while j + 1 < chars.count {
            if chars[j] == needle[0] && chars[j + 1] == needle[1] { return j }
            j += 1
        }
        return nil
    }

    /// If `lines[start]` opens a display-math block (`$$` or `\[` at the start of the line), the
    /// TeX inside and the index after the closing line. A block may span blank lines; it must
    /// close with only whitespace after the closing delimiter, otherwise it's left to the
    /// paragraph parser.
    static func displayBlock(_ lines: [String], start: Int) -> (tex: String, next: Int)? {
        let first = lines[start].trimmingCharacters(in: .whitespaces)
        let open: String, close: String
        if first.hasPrefix("$$") { open = "$$"; close = "$$" }
        else if first.hasPrefix("\\[") { open = "\\["; close = "\\]" }
        else { return nil }
        var body = String(first.dropFirst(open.count))
        // Closing delimiter on the opening line.
        if let r = body.range(of: close) {
            guard body[r.upperBound...].trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
            let tex = String(body[..<r.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            return tex.isEmpty ? nil : (tex, start + 1)
        }
        var j = start + 1
        while j < lines.count {
            let line = lines[j]
            if let r = line.range(of: close) {
                guard line[r.upperBound...].trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
                body += "\n" + line[..<r.lowerBound]
                let tex = body.trimmingCharacters(in: .whitespacesAndNewlines)
                return tex.isEmpty ? nil : (tex, j + 1)
            }
            body += "\n" + line
            j += 1
        }
        return nil
    }
}

#if canImport(UIKit)
/// Renders LaTeX to images with SwiftMath, cached by content, size and color.
@MainActor
public enum SHMathRenderer {
    public struct Rendered: Sendable {
        public let image: UIImage
        /// Distance from the image's bottom edge up to the text baseline.
        public let baselineFromBottom: CGFloat
    }

    private final class Box: NSObject, Sendable {
        let value: Rendered?
        init(_ value: Rendered?) { self.value = value }
    }
    private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 400
        return c
    }()

    /// nil when SwiftMath can't parse the TeX (an unsupported command, unbalanced braces).
    public static func render(_ tex: String, fontSize: CGFloat, color: UIColor, display: Bool) -> Rendered? {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.getRed(&r, green: &g, blue: &b, alpha: &a)
        let key = "\(display ? "d" : "i")|\(Int((fontSize * 10).rounded()))|\(Int(r * 255)),\(Int(g * 255)),\(Int(b * 255)),\(Int(a * 255))|\(tex)" as NSString
        if let hit = cache.object(forKey: key) { return hit.value }
        var math = MathImage(latex: tex, fontSize: fontSize, textColor: color, labelMode: display ? .display : .text, textAlignment: .left)
        let (error, image, info) = math.asImage()
        var rendered: Rendered? = nil
        if error == nil, let image, let info, image.size.width > 0, image.size.height > 0 {
            // MathImage centres the formula vertically: the drawn height is ascent + descent, but
            // never less than half the font size.
            let drawn = max(info.ascent + info.descent, fontSize / 2)
            let baseline = (image.size.height - drawn) / 2 + info.descent
            rendered = Rendered(image: image, baselineFromBottom: baseline)
        }
        cache.setObject(Box(rendered), forKey: key)
        return rendered
    }

    /// Inline math as a text attachment sitting on the line's baseline, or the source text when
    /// it can't be rendered.
    static func attachmentString(for span: SHMathSpan, font: UIFont, color: UIColor, attributes: [NSAttributedString.Key: Any]) -> NSAttributedString {
        guard let rendered = render(span.tex, fontSize: font.pointSize * 1.06, color: color, display: span.display) else {
            return NSAttributedString(string: span.raw, attributes: attributes)
        }
        let attachment = NSTextAttachment()
        attachment.image = rendered.image
        attachment.bounds = CGRect(x: 0, y: -rendered.baselineFromBottom, width: rendered.image.size.width, height: rendered.image.size.height)
        attachment.accessibilityLabel = span.tex
        let out = NSMutableAttributedString(attachment: attachment)
        var attrs = attributes
        attrs.removeValue(forKey: .link)
        out.addAttributes(attrs, range: NSRange(location: 0, length: out.length))
        return out
    }
}
#endif
