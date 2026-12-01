import CryptoKit
import Foundation

/// A Tailcat client identity bundle (`private_key`, `public_key`, `preshared_key`).
public struct Identity: Sendable, Codable, Hashable {
    public let json: String
    public let publicKey: NodePublicKey
    let privateKey: String
    let presharedKey: String
    let privateKeyRaw: Data

    public init(json: String) throws {
        struct Keys: Decodable {
            var private_key: String
            var public_key: String
            var preshared_key: String
        }
        do {
            let keys = try JSONDecoder().decode(Keys.self, from: Data(json.utf8))
            guard let publicKey = NodePublicKey(rawValue: keys.public_key),
                  keys.private_key.hasPrefix("privkey:"),
                  let privRaw = Data(hexString: String(keys.private_key.dropFirst("privkey:".count))),
                  privRaw.count == 32,
                  keys.preshared_key.hasPrefix("psk:"),
                  let pskRaw = Data(hexString: String(keys.preshared_key.dropFirst("psk:".count))),
                  pskRaw.count == 32 else {
                throw TailcatError.invalidKey("missing or invalid keys")
            }
            let derived = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privRaw).publicKey.rawRepresentation
            let expected = "nodekey:" + derived.hexString
            guard expected == keys.public_key.lowercased() else {
                throw TailcatError.invalidKey("public and private keys do not match")
            }
            self.json = json
            self.publicKey = publicKey
            self.privateKey = keys.private_key
            self.presharedKey = keys.preshared_key
            self.privateKeyRaw = privRaw
        } catch let error as TailcatError {
            throw error
        } catch {
            throw TailcatError.invalidKey("invalid identity JSON: \(error)")
        }
    }

    public static func generate() throws -> Identity {
        let priv = Curve25519.KeyAgreement.PrivateKey()
        let privHex = "privkey:" + priv.rawRepresentation.hexString
        let pubHex = "nodekey:" + priv.publicKey.rawRepresentation.hexString
        let pskHex = "psk:" + CryptoRandom.bytes(32).hexString
        struct Bundle: Encodable {
            let private_key: String
            let public_key: String
            let preshared_key: String
        }
        let data = try JSONEncoder().encode(Bundle(private_key: privHex, public_key: pubHex, preshared_key: pskHex))
        return try Identity(json: String(decoding: data, as: UTF8.self))
    }

    public init(from decoder: any Decoder) throws {
        try self.init(json: decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(json)
    }

    func curve25519PrivateKey() throws -> Curve25519.KeyAgreement.PrivateKey {
        try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKeyRaw)
    }
}
