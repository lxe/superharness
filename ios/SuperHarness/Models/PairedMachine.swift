import Foundation

/// A desktop this phone is paired with. The phone can hold several and shows one at a time.
/// The token for each machine is kept in the Keychain, never in this record.
public struct PairedMachine: Codable, Identifiable, Equatable, Sendable {
    /// The desktop's own id from pairing, or a generated one for a connection set up before
    /// pairing existed.
    public var id: String
    public var name: String
    public var urlString: String
    /// Persistent Tailcat address (`tc...`) for zero-config encrypted remote access.
    public var tailcatAddress: String?
    /// Desktop mobile API port (used when dialing via Tailcat).
    public var remotePort: Int?
    /// Direct candidate base URLs (Tailscale DNS/IP and LAN) for automatic transport negotiation.
    public var candidateURLs: [String]?
    /// Most recently negotiated transport (`tailscale`, `tailcat`, or `lan`).
    public var transport: MobileTransport?

    public init(
        id: String,
        name: String,
        urlString: String,
        tailcatAddress: String? = nil,
        remotePort: Int? = nil,
        candidateURLs: [String]? = nil,
        transport: MobileTransport? = nil
    ) {
        self.id = id
        self.name = name
        self.urlString = urlString
        self.tailcatAddress = tailcatAddress
        self.remotePort = remotePort
        self.candidateURLs = candidateURLs
        self.transport = transport
    }

    /// The address without the scheme, e.g. "100.64.0.3:47890" (or "Tailcat" when connected via Tailcat).
    public var address: String {
        if effectiveTransport == .tailcat, tailcatAddress != nil {
            return "Tailcat encrypted tunnel"
        }
        guard let url = URL(string: urlString), let host = url.host else { return urlString }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    /// Resolved transport label (Tailscale when on Tailscale, else Tailcat by default when available, else LAN).
    public var effectiveTransport: MobileTransport {
        if let transport { return transport }
        if let url = URL(string: urlString), MobileTransport.classify(url: url) == .tailscale {
            return .tailscale
        }
        if let tc = tailcatAddress, !tc.isEmpty {
            return .tailcat
        }
        if let url = URL(string: urlString) {
            return MobileTransport.classify(url: url)
        }
        return .tailcat
    }

    /// The name to show: the desktop's name, or its address when it has none.
    public var displayName: String {
        name.isEmpty ? address : name
    }

    /// SF Symbol for this paired machine (`laptopcomputer` for laptop-like hostnames, `desktopcomputer` otherwise).
    public var symbolName: String {
        let tokens = displayName
            .lowercased()
            .split { !$0.isLetter && !$0.isNumber }
            .map(String.init)
        let isLaptop = tokens.contains { token in
            token.contains("book")
                || token.contains("laptop")
                || token.contains("thinkpad")
                || token.contains("framework")
                || token == "air"
                || token == "xps"
        }
        return isLaptop ? "laptopcomputer" : "desktopcomputer"
    }

    /// Keychain account that holds this machine's token.
    public var tokenAccount: String { Self.tokenAccount(for: id) }

    public static func tokenAccount(for id: String) -> String { "desktop:\(id)" }
}

/// List operations on paired machines, kept free of storage so they can be tested directly.
public enum PairedMachines {
    /// Adds `machine`, or replaces the entry with the same id in place, so pairing again with
    /// a desktop updates it instead of listing it twice.
    public static func upserting(_ machine: PairedMachine, into list: [PairedMachine]) -> [PairedMachine] {
        var next = list
        if let index = next.firstIndex(where: { $0.id == machine.id }) {
            next[index] = machine
        } else {
            next.append(machine)
        }
        return next
    }

    /// The machine `offset` places after `id` in the list, wrapping around at both ends.
    /// Nil when there is nothing to switch to.
    public static func neighbor(of id: String, in list: [PairedMachine], offset: Int) -> PairedMachine? {
        guard list.count > 1, let index = list.firstIndex(where: { $0.id == id }) else { return nil }
        let count = list.count
        let target = ((index + offset) % count + count) % count
        return target == index ? nil : list[target]
    }

    public static func decode(_ data: Data?) -> [PairedMachine] {
        guard let data else { return [] }
        return (try? JSONDecoder().decode([PairedMachine].self, from: data)) ?? []
    }

    public static func encode(_ list: [PairedMachine]) -> Data? {
        try? JSONEncoder().encode(list)
    }
}
