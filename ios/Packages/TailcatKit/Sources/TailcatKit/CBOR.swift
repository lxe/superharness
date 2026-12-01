import Foundation

/// Minimal RFC 8949 CBOR value representation, decoder, and encoder for Tailcat addresses.
enum CBORValue: Sendable, Equatable {
    case unsigned(UInt64)
    case negative(Int64) // decoded value (always < 0)
    case bytes(Data)
    case text(String)
    case array([CBORValue])
    case map([(CBORValue, CBORValue)])
    case bool(Bool)
    case null

    static func == (lhs: CBORValue, rhs: CBORValue) -> Bool {
        switch (lhs, rhs) {
        case (.unsigned(let a), .unsigned(let b)): a == b
        case (.negative(let a), .negative(let b)): a == b
        case (.bytes(let a), .bytes(let b)): a == b
        case (.text(let a), .text(let b)): a == b
        case (.array(let a), .array(let b)): a == b
        case (.bool(let a), .bool(let b)): a == b
        case (.null, .null): true
        case (.map(let a), .map(let b)):
            a.count == b.count && zip(a, b).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        default: false
        }
    }

    var int64Value: Int64? {
        switch self {
        case .unsigned(let u) where u <= UInt64(Int64.max): Int64(u)
        case .negative(let n): n
        default: nil
        }
    }

    var bytesValue: Data? {
        if case .bytes(let d) = self { return d }
        return nil
    }

    var stringValue: String? {
        if case .text(let s) = self { return s }
        return nil
    }

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    var arrayValue: [CBORValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    var stringMapValue: [String: CBORValue]? {
        guard case .map(let pairs) = self else { return nil }
        var dict: [String: CBORValue] = [:]
        dict.reserveCapacity(pairs.count)
        for (k, v) in pairs {
            guard case .text(let key) = k else { return nil }
            dict[key] = v
        }
        return dict
    }
}

enum CBORError: Error, Sendable, CustomStringConvertible {
    case truncated
    case invalidAdditionalInfo(UInt8)
    case invalidUTF8
    case unsupportedType(UInt8)
    case trailingBytes(Int)
    case nestingTooDeep
    case integerOverflow

    var description: String {
        switch self {
        case .truncated: "unexpected end of CBOR input"
        case .invalidAdditionalInfo(let info): "invalid CBOR additional info \(info)"
        case .invalidUTF8: "invalid UTF-8 string in CBOR"
        case .unsupportedType(let major): "unsupported CBOR major/simple type \(major)"
        case .trailingBytes(let n): "\(n) trailing bytes after CBOR item"
        case .nestingTooDeep: "CBOR nesting depth exceeded"
        case .integerOverflow: "CBOR integer overflow"
        }
    }
}

enum CBORCodec {
    private static let maxDepth = 16

    static func decode(_ data: Data) throws -> CBORValue {
        var cursor = Cursor(bytes: [UInt8](data))
        let value = try cursor.readValue(depth: 0)
        if cursor.remaining > 0 {
            throw CBORError.trailingBytes(cursor.remaining)
        }
        return value
    }

    static func encode(_ value: CBORValue) -> Data {
        var out = [UInt8]()
        out.reserveCapacity(128)
        writeValue(value, to: &out)
        return Data(out)
    }

    private struct Cursor {
        let bytes: [UInt8]
        var index: Int = 0

        var remaining: Int { bytes.count - index }

        mutating func readByte() throws -> UInt8 {
            guard index < bytes.count else { throw CBORError.truncated }
            defer { index += 1 }
            return bytes[index]
        }

        mutating func readSlice(_ count: Int) throws -> ArraySlice<UInt8> {
            guard count >= 0, index + count <= bytes.count else { throw CBORError.truncated }
            let slice = bytes[index..<(index + count)]
            index += count
            return slice
        }

        mutating func readArgument(_ additional: UInt8) throws -> UInt64 {
            switch additional {
            case 0...23:
                return UInt64(additional)
            case 24:
                return UInt64(try readByte())
            case 25:
                let s = try readSlice(2)
                return (UInt64(s[s.startIndex]) << 8) | UInt64(s[s.startIndex + 1])
            case 26:
                let s = try readSlice(4)
                let i = s.startIndex
                return (UInt64(s[i]) << 24) | (UInt64(s[i + 1]) << 16) | (UInt64(s[i + 2]) << 8) | UInt64(s[i + 3])
            case 27:
                let s = try readSlice(8)
                var val: UInt64 = 0
                for b in s { val = (val << 8) | UInt64(b) }
                return val
            default:
                throw CBORError.invalidAdditionalInfo(additional)
            }
        }

        mutating func readValue(depth: Int) throws -> CBORValue {
            guard depth <= maxDepth else { throw CBORError.nestingTooDeep }
            let head = try readByte()
            let major = head >> 5
            let additional = head & 0x1F

            switch major {
            case 0: // unsigned integer
                return .unsigned(try readArgument(additional))

            case 1: // negative integer: -1 - arg
                let arg = try readArgument(additional)
                guard arg <= UInt64(Int64.max) else { throw CBORError.integerOverflow }
                return .negative(-1 - Int64(arg))

            case 2: // byte string
                if additional == 31 {
                    var acc = Data()
                    while true {
                        guard index < bytes.count else { throw CBORError.truncated }
                        if bytes[index] == 0xFF { index += 1; break }
                        guard case .bytes(let chunk) = try readValue(depth: depth + 1) else {
                            throw CBORError.unsupportedType(major)
                        }
                        acc.append(chunk)
                    }
                    return .bytes(acc)
                }
                let len = try readArgument(additional)
                guard len <= UInt64(remaining) else { throw CBORError.truncated }
                return .bytes(Data(try readSlice(Int(len))))

            case 3: // text string
                if additional == 31 {
                    var acc = ""
                    while true {
                        guard index < bytes.count else { throw CBORError.truncated }
                        if bytes[index] == 0xFF { index += 1; break }
                        guard case .text(let chunk) = try readValue(depth: depth + 1) else {
                            throw CBORError.unsupportedType(major)
                        }
                        acc.append(chunk)
                    }
                    return .text(acc)
                }
                let len = try readArgument(additional)
                guard len <= UInt64(remaining) else { throw CBORError.truncated }
                let slice = try readSlice(Int(len))
                guard let str = String(bytes: slice, encoding: .utf8) else {
                    throw CBORError.invalidUTF8
                }
                return .text(str)

            case 4: // array
                var items: [CBORValue] = []
                if additional == 31 {
                    while true {
                        guard index < bytes.count else { throw CBORError.truncated }
                        if bytes[index] == 0xFF { index += 1; break }
                        items.append(try readValue(depth: depth + 1))
                    }
                } else {
                    let count = try readArgument(additional)
                    guard count <= UInt64(remaining) else { throw CBORError.truncated }
                    items.reserveCapacity(Int(count))
                    for _ in 0..<count {
                        items.append(try readValue(depth: depth + 1))
                    }
                }
                return .array(items)

            case 5: // map
                var pairs: [(CBORValue, CBORValue)] = []
                if additional == 31 {
                    while true {
                        guard index < bytes.count else { throw CBORError.truncated }
                        if bytes[index] == 0xFF { index += 1; break }
                        let k = try readValue(depth: depth + 1)
                        let v = try readValue(depth: depth + 1)
                        pairs.append((k, v))
                    }
                } else {
                    let count = try readArgument(additional)
                    guard count <= UInt64(remaining) else { throw CBORError.truncated }
                    pairs.reserveCapacity(Int(count))
                    for _ in 0..<count {
                        let k = try readValue(depth: depth + 1)
                        let v = try readValue(depth: depth + 1)
                        pairs.append((k, v))
                    }
                }
                return .map(pairs)

            case 6: // semantic tag: unwrap and decode tagged content
                _ = try readArgument(additional)
                return try readValue(depth: depth + 1)

            case 7: // simple values / floats
                switch additional {
                case 20: return .bool(false)
                case 21: return .bool(true)
                case 22, 23: return .null
                default: throw CBORError.unsupportedType(head)
                }

            default:
                throw CBORError.unsupportedType(head)
            }
        }
    }

    private static func writeHeader(major: UInt8, argument: UInt64, to out: inout [UInt8]) {
        let prefix = major << 5
        switch argument {
        case 0...23:
            out.append(prefix | UInt8(argument))
        case 24...0xFF:
            out.append(prefix | 24)
            out.append(UInt8(argument))
        case 0x100...0xFFFF:
            out.append(prefix | 25)
            out.append(UInt8((argument >> 8) & 0xFF))
            out.append(UInt8(argument & 0xFF))
        case 0x1_0000...0xFFFF_FFFF:
            out.append(prefix | 26)
            out.append(UInt8((argument >> 24) & 0xFF))
            out.append(UInt8((argument >> 16) & 0xFF))
            out.append(UInt8((argument >> 8) & 0xFF))
            out.append(UInt8(argument & 0xFF))
        default:
            out.append(prefix | 27)
            for shift in stride(from: 56, through: 0, by: -8) {
                out.append(UInt8((argument >> shift) & 0xFF))
            }
        }
    }

    private static func writeValue(_ value: CBORValue, to out: inout [UInt8]) {
        switch value {
        case .unsigned(let u):
            writeHeader(major: 0, argument: u, to: &out)
        case .negative(let n):
            precondition(n < 0)
            let encoded = UInt64(bitPattern: -(n + 1))
            writeHeader(major: 1, argument: encoded, to: &out)
        case .bytes(let data):
            writeHeader(major: 2, argument: UInt64(data.count), to: &out)
            out.append(contentsOf: data)
        case .text(let str):
            let utf8 = Array(str.utf8)
            writeHeader(major: 3, argument: UInt64(utf8.count), to: &out)
            out.append(contentsOf: utf8)
        case .array(let items):
            writeHeader(major: 4, argument: UInt64(items.count), to: &out)
            for item in items { writeValue(item, to: &out) }
        case .map(let pairs):
            writeHeader(major: 5, argument: UInt64(pairs.count), to: &out)
            for (k, v) in pairs {
                writeValue(k, to: &out)
                writeValue(v, to: &out)
            }
        case .bool(let b):
            out.append(b ? 0xF5 : 0xF4)
        case .null:
            out.append(0xF6)
        }
    }
}
