import Foundation

/// Errors returned by TailcatKit.
public enum TailcatError: Error, Sendable, Equatable, CustomStringConvertible, LocalizedError {
    case invalidArgument(String)
    case invalidAddress(String)
    case invalidKey(String)
    case closed
    case timeout
    case invalidPort
    case unsupported(String)
    case networkError(String)
    case protocolError(String)
    case internalError(String)

    public var description: String {
        switch self {
        case .invalidArgument(let message): "invalid argument: \(message)"
        case .invalidAddress(let message): "invalid tailcat address: \(message)"
        case .invalidKey(let message): "invalid identity: \(message)"
        case .closed: "closed"
        case .timeout: "timed out"
        case .invalidPort: "invalid port"
        case .unsupported(let message): "unsupported: \(message)"
        case .networkError(let message): "network error: \(message)"
        case .protocolError(let message): "protocol error: \(message)"
        case .internalError(let message): message
        }
    }

    public var errorDescription: String? { description }
}

/// A failed send that already handed bytes to the tunnel. Do not replay them.
public struct PartialWriteError: Error, Sendable {
    public let bytesWritten: Int
    public let underlyingError: any Error
}
