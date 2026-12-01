import os

/// Receives TailcatKit lifecycle and diagnostic messages.
public protocol LogSink: Sendable {
    func log(_ message: String)
}

public struct DefaultLogger: LogSink {
    private static let logger = Logger(subsystem: "dev.tailcat.TailcatKit", category: "TailcatKit")
    public init() {}
    public func log(_ message: String) { Self.logger.info("\(message, privacy: .public)") }
}

public struct BlackholeLogger: LogSink {
    public init() {}
    public func log(_ message: String) {}
}
