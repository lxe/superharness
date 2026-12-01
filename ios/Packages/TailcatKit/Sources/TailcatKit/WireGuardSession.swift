import CryptoKit
import Foundation

/// Pure-Swift WireGuard `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s` session state machine.
/// Supports handshake initiation, response verification, CookieReply (Type 3), transport
/// encryption/decryption (Type 4), anti-replay sliding window, keepalive, and session rekeying.
final class WireGuardSession: @unchecked Sendable {
    static let noiseConstruction = Data("Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s".utf8)
    static let wgIdentifier = Data("WireGuard v1 zx2c4 Jason@zx2c4.com".utf8)
    static let wgLabelMAC1 = Data("mac1----".utf8)
    static let wgLabelCookie = Data("cookie--".utf8)

    static let initialChainKey: Data = BLAKE2s.hash256(noiseConstruction)
    static let initialHash: Data = BLAKE2s.hash256(initialChainKey, wgIdentifier)
    static let zeroNonce = try! ChaChaPoly.Nonce(data: Data(repeating: 0, count: 12))

    static let msgTypeInitiation: UInt32 = 1
    static let msgTypeResponse: UInt32 = 2
    static let msgTypeCookieReply: UInt32 = 3
    static let msgTypeTransport: UInt32 = 4

    static let rekeyAfterSeconds: TimeInterval = 120
    static let rejectAfterSeconds: TimeInterval = 180
    static let tunnelMTU = 1280

    struct ActiveKeypair: Sendable {
        let localIndex: UInt32
        let remoteIndex: UInt32
        let sendKey: SymmetricKey
        let recvKey: SymmetricKey
        let createdAt: Date
        var sendCounter: UInt64 = 0
        var replayFilter = ReplayFilter()
    }

    struct ReplayFilter: Sendable {
        private var lastCounter: UInt64 = 0
        private var hasReceived = false
        private var bitmap: [UInt64] = Array(repeating: 0, count: 32) // 2048-packet window
        private static let windowSize: UInt64 = 2048

        mutating func accept(_ counter: UInt64) -> Bool {
            if !hasReceived {
                hasReceived = true
                lastCounter = counter
                bitmap[0] = 1
                return true
            }
            if counter > lastCounter {
                let shift = counter - lastCounter
                if shift >= Self.windowSize {
                    bitmap = Array(repeating: 0, count: 32)
                } else {
                    shiftBitmap(by: Int(shift))
                }
                lastCounter = counter
                bitmap[0] |= 1
                return true
            }
            let diff = lastCounter - counter
            if diff >= Self.windowSize { return false }
            let word = Int(diff / 64)
            let bit = UInt64(1) << (diff % 64)
            if (bitmap[word] & bit) != 0 { return false }
            bitmap[word] |= bit
            return true
        }

        private mutating func shiftBitmap(by bits: Int) {
            let wordShift = bits / 64
            let bitShift = bits % 64
            var next = [UInt64](repeating: 0, count: 32)
            for i in 0..<32 {
                let dst = i + wordShift
                guard dst < 32 else { break }
                next[dst] |= bitmap[i] << bitShift
                if bitShift > 0, dst + 1 < 32 {
                    next[dst + 1] |= bitmap[i] >> (64 - bitShift)
                }
            }
            bitmap = next
        }
    }

    private struct PendingHandshake {
        let localIndex: UInt32
        let localEphemeral: Curve25519.KeyAgreement.PrivateKey
        let chainKey: Data
        let hash: Data
        let lastMAC1: Data
        let createdAt: Date
    }

    private let lock = NSLock()
    private let localStatic: Curve25519.KeyAgreement.PrivateKey
    private let localStaticPub: Data
    private let remoteStaticPub: Curve25519.KeyAgreement.PublicKey
    private let remoteStaticPubData: Data
    private let precomputedStaticStatic: Data
    private let presharedKey: Data
    private let mac1Key: Data
    private let cookieEncryptionKey: Data
    private let clock = TAI64NClock()

    private var pending: PendingHandshake?
    private var current: ActiveKeypair?
    private var previous: ActiveKeypair?
    private var cookie: Data?
    private var cookieReceivedAt: Date?

    init(
        localPrivateKey: Curve25519.KeyAgreement.PrivateKey,
        remotePublicKeyData: Data,
        presharedKey: Data
    ) throws {
        guard remotePublicKeyData.count == 32 else {
            throw TailcatError.invalidAddress("remote WireGuard public key must be 32 bytes")
        }
        guard presharedKey.count == 32 else {
            throw TailcatError.invalidKey("WireGuard preshared key must be 32 bytes")
        }
        self.localStatic = localPrivateKey
        self.localStaticPub = localPrivateKey.publicKey.rawRepresentation
        self.remoteStaticPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: remotePublicKeyData)
        self.remoteStaticPubData = remotePublicKeyData
        let ss = try localPrivateKey.sharedSecretFromKeyAgreement(with: self.remoteStaticPub)
        self.precomputedStaticStatic = ss.withUnsafeBytes { Data($0) }
        self.presharedKey = presharedKey
        self.mac1Key = BLAKE2s.hash256(Self.wgLabelMAC1, remotePublicKeyData)
        self.cookieEncryptionKey = BLAKE2s.hash256(Self.wgLabelCookie, remotePublicKeyData)
    }

    var isEstablished: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let current else { return false }
        return Date().timeIntervalSince(current.createdAt) < Self.rejectAfterSeconds
    }

    var needsRekey: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let current else { return true }
        return Date().timeIntervalSince(current.createdAt) >= Self.rekeyAfterSeconds
    }

    /// Creates a 148-byte WireGuard Handshake Initiation packet (Message Type 1).
    func createHandshakeInitiation() throws -> Data {
        let ephemeral = Curve25519.KeyAgreement.PrivateKey()
        let ephemeralPub = ephemeral.publicKey.rawRepresentation

        var ck = Self.initialChainKey
        var h = Self.initialHash
        h = BLAKE2s.hash256(h, remoteStaticPubData)

        ck = BLAKE2s.kdf1(key: ck, input: ephemeralPub)
        h = BLAKE2s.hash256(h, ephemeralPub)

        let esShared = try ephemeral.sharedSecretFromKeyAgreement(with: remoteStaticPub)
        let esBytes = esShared.withUnsafeBytes { Data($0) }
        let (ck1, k1) = BLAKE2s.kdf2(key: ck, input: esBytes)
        ck = ck1

        let staticSealed = try ChaChaPoly.seal(
            localStaticPub,
            using: SymmetricKey(data: k1),
            nonce: Self.zeroNonce,
            authenticating: h
        )
        var encryptedStatic = Data(capacity: 48)
        encryptedStatic.append(staticSealed.ciphertext)
        encryptedStatic.append(staticSealed.tag)
        h = BLAKE2s.hash256(h, encryptedStatic)

        let (ck2, k2) = BLAKE2s.kdf2(key: ck, input: precomputedStaticStatic)
        ck = ck2

        let timestamp = clock.now()
        let tsSealed = try ChaChaPoly.seal(
            timestamp,
            using: SymmetricKey(data: k2),
            nonce: Self.zeroNonce,
            authenticating: h
        )
        var encryptedTimestamp = Data(capacity: 28)
        encryptedTimestamp.append(tsSealed.ciphertext)
        encryptedTimestamp.append(tsSealed.tag)
        h = BLAKE2s.hash256(h, encryptedTimestamp)

        var senderIndex = CryptoRandom.uint32()
        if senderIndex == 0 { senderIndex = 1 }

        var msg = [UInt8](repeating: 0, count: 148)
        storeLE32(Self.msgTypeInitiation, into: &msg, at: 0)
        storeLE32(senderIndex, into: &msg, at: 4)
        msg.replaceSubrange(8..<40, with: ephemeralPub)
        msg.replaceSubrange(40..<88, with: encryptedStatic)
        msg.replaceSubrange(88..<116, with: encryptedTimestamp)

        let mac1 = BLAKE2s.keyed128(key: mac1Key, message: Data(msg[0..<116]))
        msg.replaceSubrange(116..<132, with: mac1)

        lock.lock()
        if let activeCookie = cookie, let receivedAt = cookieReceivedAt,
           Date().timeIntervalSince(receivedAt) < 120 {
            let mac2 = BLAKE2s.keyed128(key: activeCookie, message: Data(msg[0..<132]))
            msg.replaceSubrange(132..<148, with: mac2)
        }
        pending = PendingHandshake(
            localIndex: senderIndex,
            localEphemeral: ephemeral,
            chainKey: ck,
            hash: h,
            lastMAC1: mac1,
            createdAt: Date()
        )
        lock.unlock()

        return Data(msg)
    }

    enum InboundEvent: Sendable {
        case handshakeComplete
        case cookieReceived
        case keepalive
        case ipPacket(Data)
        case ignored
    }

    /// Processes an incoming WireGuard packet (Response, CookieReply, or Transport Data).
    func receivePacket(_ packet: Data) -> InboundEvent {
        guard packet.count >= 4 else { return .ignored }
        let bytes = [UInt8](packet)
        let msgType = loadLE32(bytes, 0)

        switch msgType {
        case Self.msgTypeResponse:
            return handleHandshakeResponse(bytes)
        case Self.msgTypeCookieReply:
            return handleCookieReply(bytes)
        case Self.msgTypeTransport:
            return handleTransportData(bytes)
        default:
            return .ignored
        }
    }

    private func handleHandshakeResponse(_ bytes: [UInt8]) -> InboundEvent {
        guard bytes.count == 92 else { return .ignored }
        let remoteIndex = loadLE32(bytes, 4)
        let receiverIndex = loadLE32(bytes, 8)
        let remoteEphemeralData = Data(bytes[12..<44])
        let encryptedEmpty = Data(bytes[44..<60])

        lock.lock()
        guard let hs = pending, hs.localIndex == receiverIndex else {
            lock.unlock()
            return .ignored
        }
        lock.unlock()

        do {
            let remoteEphemeral = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: remoteEphemeralData)
            var h = BLAKE2s.hash256(hs.hash, remoteEphemeralData)
            var ck = BLAKE2s.kdf1(key: hs.chainKey, input: remoteEphemeralData)

            let ee = try hs.localEphemeral.sharedSecretFromKeyAgreement(with: remoteEphemeral)
            ck = BLAKE2s.kdf1(key: ck, input: ee.withUnsafeBytes { Data($0) })

            let se = try localStatic.sharedSecretFromKeyAgreement(with: remoteEphemeral)
            ck = BLAKE2s.kdf1(key: ck, input: se.withUnsafeBytes { Data($0) })

            let (ckNext, tau, key) = BLAKE2s.kdf3(key: ck, input: presharedKey)
            ck = ckNext
            h = BLAKE2s.hash256(h, tau)

            let sealed = try ChaChaPoly.SealedBox(
                nonce: Self.zeroNonce,
                ciphertext: Data(),
                tag: encryptedEmpty
            )
            _ = try ChaChaPoly.open(sealed, using: SymmetricKey(data: key), authenticating: h)
            h = BLAKE2s.hash256(h, encryptedEmpty)

            // Initiator derives (sendKey, recvKey) from KDF2(ck, empty)
            let (sendKeyData, recvKeyData) = BLAKE2s.kdf2(key: ck, input: Data())
            let kp = ActiveKeypair(
                localIndex: hs.localIndex,
                remoteIndex: remoteIndex,
                sendKey: SymmetricKey(data: sendKeyData),
                recvKey: SymmetricKey(data: recvKeyData),
                createdAt: Date()
            )

            lock.lock()
            if pending?.localIndex == hs.localIndex {
                pending = nil
            }
            previous = current
            current = kp
            lock.unlock()

            return .handshakeComplete
        } catch {
            return .ignored
        }
    }

    private func handleCookieReply(_ bytes: [UInt8]) -> InboundEvent {
        guard bytes.count == 64 else { return .ignored }
        let receiverIndex = loadLE32(bytes, 4)
        let nonce24 = Data(bytes[8..<32])
        let encryptedCookie = Data(bytes[32..<64])

        lock.lock()
        guard let hs = pending, hs.localIndex == receiverIndex else {
            lock.unlock()
            return .ignored
        }
        let lastMAC1 = hs.lastMAC1
        lock.unlock()

        guard let decrypted = try? XChaChaPoly.open(
            ciphertextAndTag: encryptedCookie,
            key: cookieEncryptionKey,
            nonce24: nonce24,
            authenticating: lastMAC1
        ), decrypted.count == 16 else {
            return .ignored
        }

        lock.lock()
        cookie = decrypted
        cookieReceivedAt = Date()
        lock.unlock()
        return .cookieReceived
    }

    private func handleTransportData(_ bytes: [UInt8]) -> InboundEvent {
        guard bytes.count >= 32 else { return .ignored } // 16B header + 16B Poly1305 tag minimum
        let receiverIndex = loadLE32(bytes, 4)
        let counter = loadLE64(bytes, 8)

        lock.lock()
        let useCurrent: Bool
        let recvKey: SymmetricKey
        if let cur = current, cur.localIndex == receiverIndex {
            useCurrent = true
            recvKey = cur.recvKey
        } else if let prev = previous, prev.localIndex == receiverIndex {
            useCurrent = false
            recvKey = prev.recvKey
        } else {
            lock.unlock()
            return .ignored
        }
        lock.unlock()

        var nonceBytes = [UInt8](repeating: 0, count: 12)
        storeLE64(counter, into: &nonceBytes, at: 4)

        let payloadStart = 16
        let tagStart = bytes.count - 16
        let plaintext: Data
        do {
            let sealed = try ChaChaPoly.SealedBox(
                nonce: ChaChaPoly.Nonce(data: nonceBytes),
                ciphertext: bytes[payloadStart..<tagStart],
                tag: bytes[tagStart..<bytes.count]
            )
            plaintext = try ChaChaPoly.open(sealed, using: recvKey)
        } catch {
            return .ignored
        }

        // Update replay window only after authentication succeeds.
        lock.lock()
        let accepted: Bool
        if useCurrent {
            accepted = current?.replayFilter.accept(counter) ?? false
        } else {
            accepted = previous?.replayFilter.accept(counter) ?? false
        }
        lock.unlock()
        guard accepted else { return .ignored }

        if plaintext.isEmpty {
            return .keepalive
        }

        // Strip WireGuard 16-byte padding using the IPv6 Payload Length field.
        guard plaintext.count >= 40 else { return .ignored }
        let version = plaintext[plaintext.startIndex] >> 4
        guard version == 6 else { return .ignored }
        let payloadLen = (Int(plaintext[plaintext.startIndex + 4]) << 8) | Int(plaintext[plaintext.startIndex + 5])
        let totalIPv6Len = 40 + payloadLen
        guard totalIPv6Len <= plaintext.count else { return .ignored }
        return .ipPacket(Data(plaintext.prefix(totalIPv6Len)))
    }

    /// Encrypts an outbound IPv6 packet (or empty Data for a WireGuard keepalive) into a Type 4 Transport packet.
    func encryptTransport(ipPacket: Data) throws -> Data? {
        lock.lock()
        guard var cur = current else {
            lock.unlock()
            return nil
        }
        if Date().timeIntervalSince(cur.createdAt) >= Self.rejectAfterSeconds {
            lock.unlock()
            return nil
        }
        let counter = cur.sendCounter
        cur.sendCounter &+= 1
        let remoteIndex = cur.remoteIndex
        let sendKey = cur.sendKey
        current = cur
        lock.unlock()

        // Pad to multiple of 16 bytes, capped at tunnelMTU (matching wireguard-go).
        var padded = ipPacket
        if !padded.isEmpty {
            let capped = min(Self.tunnelMTU, padded.count)
            let rem = capped % 16
            if rem != 0 {
                let padLen = min(16 - rem, max(0, Self.tunnelMTU - padded.count))
                if padLen > 0 {
                    padded.append(Data(repeating: 0, count: padLen))
                }
            }
        }

        var nonceBytes = [UInt8](repeating: 0, count: 12)
        storeLE64(counter, into: &nonceBytes, at: 4)
        let sealed = try ChaChaPoly.seal(
            padded,
            using: sendKey,
            nonce: ChaChaPoly.Nonce(data: nonceBytes)
        )

        var header = [UInt8](repeating: 0, count: 16)
        storeLE32(Self.msgTypeTransport, into: &header, at: 0)
        storeLE32(remoteIndex, into: &header, at: 4)
        storeLE64(counter, into: &header, at: 8)

        var out = Data(capacity: 16 + sealed.ciphertext.count + 16)
        out.append(contentsOf: header)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }
}
