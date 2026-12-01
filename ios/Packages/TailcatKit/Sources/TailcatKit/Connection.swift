import Foundation

/// A bidirectional TCP stream running over an encrypted Tailcat WireGuard tunnel.
/// One `receive` and one `send` may run concurrently.
public final class Connection: Sendable {
    public let remoteAddress: String?
    public let localAddress: String?
    public let localPort: UInt16?

    private let stream: TCPStreamHandle

    init(stream: TCPStreamHandle) {
        self.stream = stream
        self.remoteAddress = stream.remoteAddress
        self.localAddress = stream.localAddress
        self.localPort = stream.localPort
    }

    /// Returns available bytes up to `maxLength`, or empty `Data` at TCP EOF.
    public func receive(maxLength: Int = 65_536, timeout: Duration? = nil) async throws -> Data {
        try await stream.receive(maxLength: maxLength, timeout: timeout)
    }

    /// Sends all bytes under an optional deadline.
    public func send(_ data: Data, timeout: Duration? = nil) async throws {
        try await stream.send(data, timeout: timeout)
    }

    /// Sends TCP FIN on the write half while still allowing reads until peer EOF.
    public func closeWrite(timeout: Duration? = nil) async throws {
        try await stream.closeWrite()
    }

    /// Async sequence yielding received chunks until TCP EOF or error.
    public var incoming: AsyncThrowingStream<Data, any Error> {
        AsyncThrowingStream(unfolding: { [self] in
            let data = try await receive()
            return data.isEmpty ? nil : data
        })
    }

    /// Closes the TCP stream cleanly.
    public func close() async {
        await stream.close()
    }
}
