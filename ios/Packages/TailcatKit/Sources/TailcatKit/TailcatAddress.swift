import Foundation

/// A node's public key in tailcat's text form, "nodekey:" followed by 64 hex digits.
public struct NodePublicKey: Sendable, Hashable, Codable, RawRepresentable, CustomStringConvertible {
    public let rawValue: String

    public init?(rawValue: String) {
        guard rawValue.hasPrefix("nodekey:") else { return nil }
        let hex = rawValue.dropFirst("nodekey:".count)
        guard hex.count == 64, hex.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        self.rawValue = rawValue
    }

    public init(raw32: Data) {
        precondition(raw32.count == 32)
        self.rawValue = "nodekey:" + raw32.hexString
    }

    public var rawBytes: Data {
        Data(hexString: String(rawValue.dropFirst("nodekey:".count)))!
    }

    public var description: String { rawValue }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let key = NodePublicKey(rawValue: raw) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not a nodekey:<hex> string"))
        }
        self = key
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// Internal wire representation of a DERP relay node (mirrors `tailscale/tailcat/wire.go`).
struct DERPNodeSpec: Sendable, Hashable, Codable {
    var name: String
    var regionID: Int
    var hostName: String
    var certName: String
    var ipv4: String
    var ipv6: String
    var stunPort: Int
    var derpPort: Int
    var stunOnly: Bool
    var insecureForTests: Bool

    var effectiveDERPPort: UInt16 {
        derpPort > 0 && derpPort <= 65535 ? UInt16(derpPort) : 443
    }

    enum CodingKeys: String, CodingKey {
        case name = "Name"
        case regionID = "RegionID"
        case hostName = "HostName"
        case certName = "CertName"
        case ipv4 = "IPv4"
        case ipv6 = "IPv6"
        case stunPort = "STUNPort"
        case derpPort = "DERPPort"
        case stunOnly = "STUNOnly"
        case insecureForTests = "InsecureForTests"
    }

    init(
        name: String = "",
        regionID: Int = 0,
        hostName: String = "",
        certName: String = "",
        ipv4: String = "",
        ipv6: String = "",
        stunPort: Int = 0,
        derpPort: Int = 0,
        stunOnly: Bool = false,
        insecureForTests: Bool = false
    ) {
        self.name = name
        self.regionID = regionID
        self.hostName = hostName
        self.certName = certName
        self.ipv4 = ipv4
        self.ipv6 = ipv6
        self.stunPort = stunPort
        self.derpPort = derpPort
        self.stunOnly = stunOnly
        self.insecureForTests = insecureForTests
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        regionID = try c.decodeIfPresent(Int.self, forKey: .regionID) ?? 0
        hostName = try c.decodeIfPresent(String.self, forKey: .hostName) ?? ""
        certName = try c.decodeIfPresent(String.self, forKey: .certName) ?? ""
        ipv4 = try c.decodeIfPresent(String.self, forKey: .ipv4) ?? ""
        ipv6 = try c.decodeIfPresent(String.self, forKey: .ipv6) ?? ""
        stunPort = try c.decodeIfPresent(Int.self, forKey: .stunPort) ?? 0
        derpPort = try c.decodeIfPresent(Int.self, forKey: .derpPort) ?? 0
        stunOnly = try c.decodeIfPresent(Bool.self, forKey: .stunOnly) ?? false
        insecureForTests = try c.decodeIfPresent(Bool.self, forKey: .insecureForTests) ?? false
    }
}

struct DERPRegionSpec: Sendable, Hashable, Codable {
    var regionID: Int
    var regionCode: String
    var regionName: String
    var nodes: [DERPNodeSpec]

    enum CodingKeys: String, CodingKey {
        case regionID = "RegionID"
        case regionCode = "RegionCode"
        case regionName = "RegionName"
        case nodes = "Nodes"
    }

    init(regionID: Int = 0, regionCode: String = "", regionName: String = "", nodes: [DERPNodeSpec] = []) {
        self.regionID = regionID
        self.regionCode = regionCode
        self.regionName = regionName
        self.nodes = nodes
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        regionID = try c.decodeIfPresent(Int.self, forKey: .regionID) ?? 0
        regionCode = try c.decodeIfPresent(String.self, forKey: .regionCode) ?? ""
        regionName = try c.decodeIfPresent(String.self, forKey: .regionName) ?? ""
        let rawNodes = try c.decodeIfPresent([DERPNodeSpec?].self, forKey: .nodes) ?? []
        nodes = rawNodes.compactMap { $0 }
    }
}

struct ParsedConnInfo: Sendable, Equatable {
    var serverPublicKey: Data // 32 bytes
    var serverDiscoPublicKey: Data? // 32 bytes
    var presharedKey: Data // 32 bytes (all zero if unset)
    var hybrid: Bool
    var regions: [DERPRegionSpec]
    var regionID: Int
}

/// A server's tailcat address (the "tc..." string a tailcat server announces).
public struct TailcatAddress: Sendable, Hashable, Codable, RawRepresentable, CustomStringConvertible {
    public static let defaultDERPMapURL = URL(string: "https://tailcat.dev/derpmap.json")!

    public let rawValue: String

    public init?(rawValue: String) {
        guard rawValue.hasPrefix("tc"), rawValue.count > 2, !rawValue.utf8.contains(0) else { return nil }
        self.rawValue = rawValue
    }

    public var description: String { rawValue }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let address = TailcatAddress(rawValue: raw) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not a tc... address"))
        }
        self = address
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// Parses public metadata locally (without network access). Omits the pre-shared key from JSON.
    public func parse() throws -> AddressInfo {
        let connInfo = try decodeWire()
        return try AddressInfo(connInfo: connInfo)
    }

    /// Embeds relay details into the address, fetching the DERP map if needed.
    public func resolved(derpMapURL: URL? = nil, timeout: Duration? = .seconds(10)) async throws -> TailcatAddress {
        var info = try decodeWire()
        if !info.regions.isEmpty {
            return self
        }
        guard info.regionID > 0 else {
            throw TailcatError.invalidAddress("address has neither embedded relay nor positive region ID")
        }
        let region = try await DERPMapFetcher.shared.region(
            forID: info.regionID,
            mapURL: derpMapURL ?? Self.defaultDERPMapURL,
            timeout: timeout
        )
        let usable = Array(region.nodes.filter { !$0.stunOnly }.prefix(2))
        var compactRegion = region
        compactRegion.nodes = usable
        info.regions = [compactRegion]
        info.regionID = 0
        return try Self.encodeWire(info)
    }

    func decodeWire() throws -> ParsedConnInfo {
        let b64 = String(rawValue.dropFirst(2))
        guard let rawCBOR = Self.decodeBase64URLNoPadding(b64) else {
            throw TailcatError.invalidAddress("invalid base64url encoding")
        }
        let value: CBORValue
        do {
            value = try CBORCodec.decode(rawCBOR)
        } catch {
            throw TailcatError.invalidAddress("CBOR decode failed: \(error)")
        }
        guard let map = value.stringMapValue else {
            throw TailcatError.invalidAddress("expected CBOR map at root")
        }
        guard let serverPub = map["p"]?.bytesValue, serverPub.count == 32 else {
            throw TailcatError.invalidAddress("missing or invalid 32-byte server public key")
        }

        var serverDisco: Data?
        if let discoVal = map["k"], discoVal != .null {
            guard let bytes = discoVal.bytesValue, bytes.count == 32 else {
                throw TailcatError.invalidAddress("invalid server disco public key")
            }
            serverDisco = bytes
        }

        let hybrid = map["y"]?.boolValue ?? false
        let wantPSKLen = hybrid ? 16 : 32
        var psk = Data(repeating: 0, count: 32)
        if let pskVal = map["q"], pskVal != .null {
            guard let pskBytes = pskVal.bytesValue, pskBytes.count == wantPSKLen else {
                throw TailcatError.invalidAddress("invalid WireGuard pre-shared key length")
            }
            psk.replaceSubrange(0..<pskBytes.count, with: pskBytes)
        }

        let regionID = Int(map["i"]?.int64Value ?? 0)

        var regions: [DERPRegionSpec] = []
        if let regVal = map["r"], regVal != .null {
            guard let regArr = regVal.arrayValue else {
                throw TailcatError.invalidAddress("regions field is not an array")
            }
            for (ri, item) in regArr.enumerated() {
                guard let rm = item.stringMapValue else {
                    throw TailcatError.invalidAddress("region \(ri) is null or not a map")
                }
                let rid = Int(rm["i"]?.int64Value ?? 0)
                let effectiveRID = rid != 0 ? rid : (ri + 1)
                let code = rm["c"]?.stringValue ?? ""
                let effectiveCode = code.isEmpty ? String(effectiveRID) : code
                let name = rm["m"]?.stringValue ?? ""

                var nodes: [DERPNodeSpec] = []
                if let nodesVal = rm["N"], nodesVal != .null {
                    guard let nodesArr = nodesVal.arrayValue else {
                        throw TailcatError.invalidAddress("region \(ri) nodes field is not an array")
                    }
                    for (ni, nodeItem) in nodesArr.enumerated() {
                        guard let nm = nodeItem.stringMapValue else {
                            throw TailcatError.invalidAddress("region \(ri) node \(ni) is null or not a map")
                        }
                        let hostName = nm["h"]?.stringValue ?? ""
                        let rawName = nm["n"]?.stringValue ?? ""
                        let nodeRID = Int(nm["i"]?.int64Value ?? 0)
                        nodes.append(DERPNodeSpec(
                            name: rawName.isEmpty ? hostName : rawName,
                            regionID: nodeRID != 0 ? nodeRID : effectiveRID,
                            hostName: hostName,
                            certName: nm["t"]?.stringValue ?? "",
                            ipv4: nm["4"]?.stringValue ?? "",
                            ipv6: nm["6"]?.stringValue ?? "",
                            stunPort: Int(nm["s"]?.int64Value ?? 0),
                            derpPort: Int(nm["d"]?.int64Value ?? 0),
                            stunOnly: false,
                            insecureForTests: nm["x"]?.boolValue ?? false
                        ))
                    }
                }
                regions.append(DERPRegionSpec(
                    regionID: effectiveRID,
                    regionCode: effectiveCode,
                    regionName: name,
                    nodes: nodes
                ))
            }
        }

        return ParsedConnInfo(
            serverPublicKey: serverPub,
            serverDiscoPublicKey: serverDisco,
            presharedKey: psk,
            hybrid: hybrid,
            regions: regions,
            regionID: regionID
        )
    }

    static func encodeWire(_ info: ParsedConnInfo) throws -> TailcatAddress {
        var pairs: [(CBORValue, CBORValue)] = []
        pairs.append((.text("p"), .bytes(info.serverPublicKey)))
        if let disco = info.serverDiscoPublicKey, !disco.allSatisfy({ $0 == 0 }) {
            pairs.append((.text("k"), .bytes(disco)))
        }
        if !info.presharedKey.allSatisfy({ $0 == 0 }) {
            let pskSlice = info.hybrid ? Data(info.presharedKey.prefix(16)) : info.presharedKey
            pairs.append((.text("q"), .bytes(pskSlice)))
        }
        if info.hybrid {
            pairs.append((.text("y"), .bool(true)))
        }
        if !info.regions.isEmpty {
            let encodedRegions: [CBORValue] = info.regions.map { reg in
                let encodedNodes: [CBORValue] = reg.nodes.filter { !$0.stunOnly }.map { node in
                    var np: [(CBORValue, CBORValue)] = []
                    if node.hostName.isEmpty && !node.name.isEmpty {
                        np.append((.text("n"), .text(node.name)))
                    }
                    if !node.hostName.isEmpty { np.append((.text("h"), .text(node.hostName))) }
                    if !node.certName.isEmpty { np.append((.text("t"), .text(node.certName))) }
                    if !node.ipv4.isEmpty { np.append((.text("4"), .text(node.ipv4))) }
                    if !node.ipv6.isEmpty { np.append((.text("6"), .text(node.ipv6))) }
                    if node.stunPort != 0 { np.append((.text("s"), .unsigned(UInt64(node.stunPort)))) }
                    if node.derpPort != 0 { np.append((.text("d"), .unsigned(UInt64(node.derpPort)))) }
                    if node.insecureForTests { np.append((.text("x"), .bool(true))) }
                    return .map(np)
                }
                var rp: [(CBORValue, CBORValue)] = []
                if !encodedNodes.isEmpty {
                    rp.append((.text("N"), .array(encodedNodes)))
                }
                return .map(rp)
            }
            pairs.append((.text("r"), .array(encodedRegions)))
        }
        if info.regionID > 0 {
            pairs.append((.text("i"), .unsigned(UInt64(info.regionID))))
        } else if info.regionID < 0 {
            pairs.append((.text("i"), .negative(Int64(info.regionID))))
        }

        let cbor = CBORCodec.encode(.map(pairs))
        let encoded = "tc" + encodeBase64URLNoPadding(cbor)
        guard let addr = TailcatAddress(rawValue: encoded) else {
            throw TailcatError.internalError("failed to encode tailcat address")
        }
        return addr
    }

    static func decodeBase64URLNoPadding(_ str: String) -> Data? {
        guard !str.contains("="), !str.contains("+"), !str.contains("/") else { return nil }
        var std = str.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = std.count % 4
        if rem == 1 { return nil }
        if rem > 0 { std.append(String(repeating: "=", count: 4 - rem)) }
        return Data(base64Encoded: std)
    }

    static func encodeBase64URLNoPadding(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

/// Public metadata extracted from a `TailcatAddress`.
public struct AddressInfo: Sendable, Hashable {
    public let serverPublicKey: NodePublicKey
    public let regionID: Int?
    public let relayHosts: [String]
    public let json: Data

    init(connInfo: ParsedConnInfo) throws {
        let key = NodePublicKey(raw32: connInfo.serverPublicKey)
        self.serverPublicKey = key
        let hosts = connInfo.regions.flatMap(\.nodes).map(\.hostName).filter { !$0.isEmpty }
        self.relayHosts = hosts
        self.regionID = (connInfo.regionID > 0 && hosts.isEmpty) ? connInfo.regionID : nil

        struct PublicJSON: Encodable {
            let public_key: String
            let region_id: Int?
            let regions: [DERPRegionSpec]?
        }
        let payload = PublicJSON(
            public_key: key.rawValue,
            region_id: connInfo.regionID > 0 ? connInfo.regionID : nil,
            regions: connInfo.regions.isEmpty ? nil : connInfo.regions
        )
        self.json = try JSONEncoder().encode(payload)
    }
}

// MARK: - DERP Map Fetcher with In-Memory ETag Cache

actor DERPMapFetcher {
    static let shared = DERPMapFetcher()

    private struct CacheEntry {
        let regions: [Int: DERPRegionSpec]
        let etag: String?
        let storedAt: Date
    }

    private struct RawDERPMap: Decodable {
        let Regions: [String: DERPRegionSpec?]?
    }

    private var cache: [URL: CacheEntry] = [:]
    private let maxAge: TimeInterval = 3600

    func region(forID id: Int, mapURL: URL, timeout: Duration?) async throws -> DERPRegionSpec {
        let regions = try await fetchRegions(from: mapURL, timeout: timeout)
        guard let region = regions[id] else {
            throw TailcatError.networkError("DERP region \(id) not found in \(mapURL.absoluteString)")
        }
        return region
    }

    private func fetchRegions(from url: URL, timeout: Duration?) async throws -> [Int: DERPRegionSpec] {
        let cached = cache[url]
        if let cached, Date().timeIntervalSince(cached.storedAt) < maxAge {
            return cached.regions
        }

        var request = URLRequest(url: url)
        request.setValue("client", forHTTPHeaderField: "Tailcat-Mode")
        if let etag = cached?.etag, !etag.isEmpty {
            request.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }
        if let timeout {
            let secs = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
            request.timeoutInterval = max(1, secs)
        } else {
            request.timeoutInterval = 10
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch {
            if let cached { return cached.regions }
            throw TailcatError.networkError("fetching DERP map \(url.absoluteString): \(error.localizedDescription)")
        }

        guard let http = response as? HTTPURLResponse else {
            if let cached { return cached.regions }
            throw TailcatError.networkError("non-HTTP response fetching DERP map")
        }
        if http.statusCode == 304, let cached {
            cache[url] = CacheEntry(regions: cached.regions, etag: cached.etag, storedAt: Date())
            return cached.regions
        }
        guard http.statusCode == 200 else {
            if let cached { return cached.regions }
            throw TailcatError.networkError("HTTP \(http.statusCode) fetching DERP map \(url.absoluteString)")
        }

        let decoded: RawDERPMap
        do {
            decoded = try JSONDecoder().decode(RawDERPMap.self, from: data)
        } catch {
            if let cached { return cached.regions }
            throw TailcatError.networkError("invalid DERP map JSON: \(error.localizedDescription)")
        }

        var result: [Int: DERPRegionSpec] = [:]
        for (k, maybeRegion) in decoded.Regions ?? [:] {
            guard let region = maybeRegion else { continue }
            let keyID = Int(k) ?? region.regionID
            result[keyID] = region
        }
        cache[url] = CacheEntry(
            regions: result,
            etag: http.value(forHTTPHeaderField: "ETag"),
            storedAt: Date()
        )
        return result
    }
}
