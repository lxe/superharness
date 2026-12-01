import CryptoKit
import Foundation
import Security

// MARK: - Secure Random & Constant-Time Helpers

enum CryptoRandom {
    static func bytes(_ count: Int) -> Data {
        var data = Data(count: count)
        let status = data.withUnsafeMutableBytes { buf in
            SecRandomCopyBytes(kSecRandomDefault, count, buf.baseAddress!)
        }
        precondition(status == errSecSuccess, "SecRandomCopyBytes failed: \(status)")
        return data
    }

    static func uint32() -> UInt32 {
        var val: UInt32 = 0
        let status = withUnsafeMutableBytes(of: &val) { buf in
            SecRandomCopyBytes(kSecRandomDefault, 4, buf.baseAddress!)
        }
        precondition(status == errSecSuccess, "SecRandomCopyBytes failed: \(status)")
        return val
    }
}

func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
        diff |= a[a.startIndex + i] ^ b[b.startIndex + i]
    }
    return diff == 0
}

@inline(__always)
func loadLE32(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
    UInt32(bytes[offset])
        | (UInt32(bytes[offset + 1]) << 8)
        | (UInt32(bytes[offset + 2]) << 16)
        | (UInt32(bytes[offset + 3]) << 24)
}

@inline(__always)
func storeLE32(_ value: UInt32, into bytes: inout [UInt8], at offset: Int) {
    bytes[offset] = UInt8(truncatingIfNeeded: value)
    bytes[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
    bytes[offset + 2] = UInt8(truncatingIfNeeded: value >> 16)
    bytes[offset + 3] = UInt8(truncatingIfNeeded: value >> 24)
}

@inline(__always)
func loadLE64(_ bytes: [UInt8], _ offset: Int) -> UInt64 {
    UInt64(loadLE32(bytes, offset)) | (UInt64(loadLE32(bytes, offset + 4)) << 32)
}

@inline(__always)
func storeLE64(_ value: UInt64, into bytes: inout [UInt8], at offset: Int) {
    storeLE32(UInt32(truncatingIfNeeded: value), into: &bytes, at: offset)
    storeLE32(UInt32(truncatingIfNeeded: value >> 32), into: &bytes, at: offset + 4)
}

@inline(__always)
func rotl32(_ x: UInt32, _ n: UInt32) -> UInt32 {
    (x << n) | (x >> (32 - n))
}

@inline(__always)
func rotr32(_ x: UInt32, _ n: UInt32) -> UInt32 {
    (x >> n) | (x << (32 - n))
}

// MARK: - BLAKE2s (RFC 7693) + HMAC-BLAKE2s + WireGuard HKDF

struct BLAKE2s {
    private static let iv: [UInt32] = [
        0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
        0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
    ]

    private static let sigma: [[Int]] = [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
        [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
        [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
        [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
        [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
        [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
        [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
        [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
        [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    ]

    private var h: [UInt32]
    private var t: UInt64 = 0
    private var buf = [UInt8](repeating: 0, count: 64)
    private var bufLen: Int = 0
    private let outLen: Int

    init(outLen: Int = 32, key: Data = Data()) {
        precondition(outLen >= 1 && outLen <= 32)
        precondition(key.count <= 32)
        self.outLen = outLen
        self.h = Self.iv
        self.h[0] ^= 0x01010000 ^ (UInt32(key.count) << 8) ^ UInt32(outLen)
        if !key.isEmpty {
            var keyBlock = [UInt8](repeating: 0, count: 64)
            for (i, b) in key.enumerated() { keyBlock[i] = b }
            update(keyBlock)
        }
    }

    mutating func update(_ data: Data) {
        update([UInt8](data))
    }

    mutating func update(_ bytes: [UInt8]) {
        var offset = 0
        while offset < bytes.count {
            if bufLen == 64 {
                t &+= 64
                compress(last: false)
                bufLen = 0
            }
            let take = min(64 - bufLen, bytes.count - offset)
            for i in 0..<take {
                buf[bufLen + i] = bytes[offset + i]
            }
            bufLen += take
            offset += take
        }
    }

    mutating func finalize() -> Data {
        t &+= UInt64(bufLen)
        for i in bufLen..<64 { buf[i] = 0 }
        compress(last: true)
        var out = [UInt8](repeating: 0, count: 32)
        for i in 0..<8 {
            storeLE32(h[i], into: &out, at: i * 4)
        }
        return Data(out.prefix(outLen))
    }

    private mutating func compress(last: Bool) {
        var v = [UInt32](repeating: 0, count: 16)
        for i in 0..<8 {
            v[i] = h[i]
            v[i + 8] = Self.iv[i]
        }
        v[12] ^= UInt32(truncatingIfNeeded: t)
        v[13] ^= UInt32(truncatingIfNeeded: t >> 32)
        if last { v[14] ^= 0xFFFFFFFF }

        var m = [UInt32](repeating: 0, count: 16)
        for i in 0..<16 {
            m[i] = loadLE32(buf, i * 4)
        }

        @inline(__always)
        func g(_ a: Int, _ b: Int, _ c: Int, _ d: Int, _ x: UInt32, _ y: UInt32) {
            v[a] = v[a] &+ v[b] &+ x
            v[d] = rotr32(v[d] ^ v[a], 16)
            v[c] = v[c] &+ v[d]
            v[b] = rotr32(v[b] ^ v[c], 12)
            v[a] = v[a] &+ v[b] &+ y
            v[d] = rotr32(v[d] ^ v[a], 8)
            v[c] = v[c] &+ v[d]
            v[b] = rotr32(v[b] ^ v[c], 7)
        }

        for r in 0..<10 {
            let s = Self.sigma[r]
            g(0, 4, 8, 12, m[s[0]], m[s[1]])
            g(1, 5, 9, 13, m[s[2]], m[s[3]])
            g(2, 6, 10, 14, m[s[4]], m[s[5]])
            g(3, 7, 11, 15, m[s[6]], m[s[7]])
            g(0, 5, 10, 15, m[s[8]], m[s[9]])
            g(1, 6, 11, 12, m[s[10]], m[s[11]])
            g(2, 7, 8, 13, m[s[12]], m[s[13]])
            g(3, 4, 9, 14, m[s[14]], m[s[15]])
        }

        for i in 0..<8 {
            h[i] ^= v[i] ^ v[i + 8]
        }
    }

    static func hash256(_ parts: Data...) -> Data {
        var ctx = BLAKE2s(outLen: 32)
        for part in parts { ctx.update(part) }
        return ctx.finalize()
    }

    static func keyed128(key: Data, message: Data) -> Data {
        var ctx = BLAKE2s(outLen: 16, key: key)
        ctx.update(message)
        return ctx.finalize()
    }

    static func hmac256(key: Data, parts: Data...) -> Data {
        var k = [UInt8](repeating: 0, count: 64)
        let keyBytes: [UInt8] = key.count > 64 ? [UInt8](hash256(key)) : [UInt8](key)
        for i in 0..<keyBytes.count { k[i] = keyBytes[i] }

        var ipad = [UInt8](repeating: 0x36, count: 64)
        var opad = [UInt8](repeating: 0x5C, count: 64)
        for i in 0..<64 {
            ipad[i] ^= k[i]
            opad[i] ^= k[i]
        }

        var inner = BLAKE2s(outLen: 32)
        inner.update(ipad)
        for part in parts { inner.update(part) }
        let innerDigest = inner.finalize()

        var outer = BLAKE2s(outLen: 32)
        outer.update(opad)
        outer.update(innerDigest)
        return outer.finalize()
    }

    static func kdf1(key: Data, input: Data) -> Data {
        let prk = hmac256(key: key, parts: input)
        return hmac256(key: prk, parts: Data([0x01]))
    }

    static func kdf2(key: Data, input: Data) -> (Data, Data) {
        let prk = hmac256(key: key, parts: input)
        let t0 = hmac256(key: prk, parts: Data([0x01]))
        let t1 = hmac256(key: prk, parts: t0, Data([0x02]))
        return (t0, t1)
    }

    static func kdf3(key: Data, input: Data) -> (Data, Data, Data) {
        let prk = hmac256(key: key, parts: input)
        let t0 = hmac256(key: prk, parts: Data([0x01]))
        let t1 = hmac256(key: prk, parts: t0, Data([0x02]))
        let t2 = hmac256(key: prk, parts: t1, Data([0x03]))
        return (t0, t1, t2)
    }
}

// MARK: - Poly1305 (RFC 8439, 5x26-bit limb arithmetic)

enum Poly1305 {
    static func mac(key: Data, message: Data) -> Data {
        precondition(key.count == 32)
        let k = [UInt8](key)

        let t0 = loadLE32(k, 0)
        let t1 = loadLE32(k, 4)
        let t2 = loadLE32(k, 8)
        let t3 = loadLE32(k, 12)

        let r0 = UInt64(t0 & 0x03FF_FFFF)
        let r1 = UInt64(((t0 >> 26) | (t1 << 6)) & 0x03FF_FF03)
        let r2 = UInt64(((t1 >> 20) | (t2 << 12)) & 0x03FF_C0FF)
        let r3 = UInt64(((t2 >> 14) | (t3 << 18)) & 0x03F0_3FFF)
        let r4 = UInt64((t3 >> 8) & 0x000F_FFFF)

        let s1 = r1 * 5
        let s2 = r2 * 5
        let s3 = r3 * 5
        let s4 = r4 * 5

        let p0 = UInt64(loadLE32(k, 16))
        let p1 = UInt64(loadLE32(k, 20))
        let p2 = UInt64(loadLE32(k, 24))
        let p3 = UInt64(loadLE32(k, 28))

        var h0: UInt64 = 0
        var h1: UInt64 = 0
        var h2: UInt64 = 0
        var h3: UInt64 = 0
        var h4: UInt64 = 0

        let msg = [UInt8](message)
        var offset = 0
        var block = [UInt8](repeating: 0, count: 16)

        while offset < msg.count {
            let remaining = msg.count - offset
            let isFull = remaining >= 16
            let hibit: UInt64 = isFull ? (1 << 24) : 0

            let b0: UInt32
            let b1: UInt32
            let b2: UInt32
            let b3: UInt32

            if isFull {
                b0 = loadLE32(msg, offset)
                b1 = loadLE32(msg, offset + 4)
                b2 = loadLE32(msg, offset + 8)
                b3 = loadLE32(msg, offset + 12)
                offset += 16
            } else {
                for i in 0..<16 { block[i] = 0 }
                for i in 0..<remaining { block[i] = msg[offset + i] }
                block[remaining] = 1
                b0 = loadLE32(block, 0)
                b1 = loadLE32(block, 4)
                b2 = loadLE32(block, 8)
                b3 = loadLE32(block, 12)
                offset += remaining
            }

            h0 &+= UInt64(b0 & 0x03FF_FFFF)
            h1 &+= UInt64(((b0 >> 26) | (b1 << 6)) & 0x03FF_FFFF)
            h2 &+= UInt64(((b1 >> 20) | (b2 << 12)) & 0x03FF_FFFF)
            h3 &+= UInt64(((b2 >> 14) | (b3 << 18)) & 0x03FF_FFFF)
            h4 &+= UInt64(b3 >> 8) | hibit

            let d0 = h0 * r0 + h1 * s4 + h2 * s3 + h3 * s2 + h4 * s1
            var d1 = h0 * r1 + h1 * r0 + h2 * s4 + h3 * s3 + h4 * s2
            var d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s4 + h4 * s3
            var d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s4
            var d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0

            var c = d0 >> 26; h0 = d0 & 0x03FF_FFFF
            d1 &+= c; c = d1 >> 26; h1 = d1 & 0x03FF_FFFF
            d2 &+= c; c = d2 >> 26; h2 = d2 & 0x03FF_FFFF
            d3 &+= c; c = d3 >> 26; h3 = d3 & 0x03FF_FFFF
            d4 &+= c; c = d4 >> 26; h4 = d4 & 0x03FF_FFFF
            h0 &+= c * 5; c = h0 >> 26; h0 &= 0x03FF_FFFF
            h1 &+= c
        }

        // Full carry chain
        var c = h1 >> 26; h1 &= 0x03FF_FFFF
        h2 &+= c; c = h2 >> 26; h2 &= 0x03FF_FFFF
        h3 &+= c; c = h3 >> 26; h3 &= 0x03FF_FFFF
        h4 &+= c; c = h4 >> 26; h4 &= 0x03FF_FFFF
        h0 &+= c * 5; c = h0 >> 26; h0 &= 0x03FF_FFFF
        h1 &+= c

        // Compute h + -p = h + 5 - 2^130
        var g0 = h0 &+ 5; c = g0 >> 26; g0 &= 0x03FF_FFFF
        var g1 = h1 &+ c; c = g1 >> 26; g1 &= 0x03FF_FFFF
        var g2 = h2 &+ c; c = g2 >> 26; g2 &= 0x03FF_FFFF
        var g3 = h3 &+ c; c = g3 >> 26; g3 &= 0x03FF_FFFF
        let g4 = h4 &+ c &- (1 << 26)

        // Select h if h < p, or g if h >= p
        let mask = (g4 >> 63) &- 1 // all 1s if g4 >= 0 (no borrow), else 0
        g0 &= mask; g1 &= mask; g2 &= mask; g3 &= mask
        let nmask = ~mask
        h0 = (h0 & nmask) | g0
        h1 = (h1 & nmask) | g1
        h2 = (h2 & nmask) | g2
        h3 = (h3 & nmask) | g3
        h4 = (h4 & nmask) | (g4 & mask)

        // Repack to 4x32-bit words and add pad s
        let f0 = ((h0) | (h1 << 26)) & 0xFFFF_FFFF
        let f1 = ((h1 >> 6) | (h2 << 20)) & 0xFFFF_FFFF
        let f2 = ((h2 >> 12) | (h3 << 14)) & 0xFFFF_FFFF
        let f3 = ((h3 >> 18) | (h4 << 8)) & 0xFFFF_FFFF

        var acc = f0 &+ p0
        let o0 = UInt32(truncatingIfNeeded: acc)
        acc = f1 &+ p1 &+ (acc >> 32)
        let o1 = UInt32(truncatingIfNeeded: acc)
        acc = f2 &+ p2 &+ (acc >> 32)
        let o2 = UInt32(truncatingIfNeeded: acc)
        acc = f3 &+ p3 &+ (acc >> 32)
        let o3 = UInt32(truncatingIfNeeded: acc)

        var tag = [UInt8](repeating: 0, count: 16)
        storeLE32(o0, into: &tag, at: 0)
        storeLE32(o1, into: &tag, at: 4)
        storeLE32(o2, into: &tag, at: 8)
        storeLE32(o3, into: &tag, at: 12)
        return Data(tag)
    }
}

// MARK: - Salsa20 / HSalsa20 / XSalsa20-Poly1305 / NaCl Box (DERP + Disco)

enum NaClBox {
    private static let sigma0: UInt32 = 0x6170_7865 // "expa"
    private static let sigma1: UInt32 = 0x3320_646E // "nd 3"
    private static let sigma2: UInt32 = 0x7962_2D32 // "2-by"
    private static let sigma3: UInt32 = 0x6B20_6574 // "te k"

    @inline(__always)
    private static func quarterRound(_ x: inout [UInt32], _ a: Int, _ b: Int, _ c: Int, _ d: Int) {
        x[b] ^= rotl32(x[a] &+ x[d], 7)
        x[c] ^= rotl32(x[b] &+ x[a], 9)
        x[d] ^= rotl32(x[c] &+ x[b], 13)
        x[a] ^= rotl32(x[d] &+ x[c], 18)
    }

    private static func salsa20Rounds(_ x: inout [UInt32]) {
        for _ in 0..<10 {
            // Column rounds
            quarterRound(&x, 0, 4, 8, 12)
            quarterRound(&x, 5, 9, 13, 1)
            quarterRound(&x, 10, 14, 2, 6)
            quarterRound(&x, 15, 3, 7, 11)
            // Row rounds
            quarterRound(&x, 0, 1, 2, 3)
            quarterRound(&x, 5, 6, 7, 4)
            quarterRound(&x, 10, 11, 8, 9)
            quarterRound(&x, 15, 12, 13, 14)
        }
    }

    static func hsalsa20(key: [UInt8], input16: [UInt8]) -> [UInt8] {
        precondition(key.count == 32 && input16.count == 16)
        var x: [UInt32] = [
            sigma0,
            loadLE32(key, 0), loadLE32(key, 4), loadLE32(key, 8),
            loadLE32(key, 12),
            sigma1,
            loadLE32(input16, 0), loadLE32(input16, 4),
            loadLE32(input16, 8), loadLE32(input16, 12),
            sigma2,
            loadLE32(key, 16), loadLE32(key, 20), loadLE32(key, 24),
            loadLE32(key, 28),
            sigma3,
        ]
        salsa20Rounds(&x)
        var out = [UInt8](repeating: 0, count: 32)
        storeLE32(x[0], into: &out, at: 0)
        storeLE32(x[5], into: &out, at: 4)
        storeLE32(x[10], into: &out, at: 8)
        storeLE32(x[15], into: &out, at: 12)
        storeLE32(x[6], into: &out, at: 16)
        storeLE32(x[7], into: &out, at: 20)
        storeLE32(x[8], into: &out, at: 24)
        storeLE32(x[9], into: &out, at: 28)
        return out
    }

    private static func salsa20Block(key: [UInt8], nonce8: [UInt8], counter: UInt64) -> [UInt8] {
        let initial: [UInt32] = [
            sigma0,
            loadLE32(key, 0), loadLE32(key, 4), loadLE32(key, 8),
            loadLE32(key, 12),
            sigma1,
            loadLE32(nonce8, 0), loadLE32(nonce8, 4),
            UInt32(truncatingIfNeeded: counter), UInt32(truncatingIfNeeded: counter >> 32),
            sigma2,
            loadLE32(key, 16), loadLE32(key, 20), loadLE32(key, 24),
            loadLE32(key, 28),
            sigma3,
        ]
        var x = initial
        salsa20Rounds(&x)
        var out = [UInt8](repeating: 0, count: 64)
        for i in 0..<16 {
            storeLE32(x[i] &+ initial[i], into: &out, at: i * 4)
        }
        return out
    }

    /// Precomputes the NaCl box shared symmetric key: HSalsa20(X25519(priv, peerPub), zeros16).
    static func precomputeSharedKey(privateKey: Curve25519.KeyAgreement.PrivateKey, peerPublicKey: Data) throws -> Data {
        let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerPublicKey)
        let shared = try privateKey.sharedSecretFromKeyAgreement(with: peer)
        let ss = shared.withUnsafeBytes { [UInt8]($0) }
        return Data(hsalsa20(key: ss, input16: [UInt8](repeating: 0, count: 16)))
    }

    /// XSalsa20-Poly1305 secretbox seal: returns 16B Poly1305 tag + ciphertext.
    static func secretboxSeal(plaintext: Data, nonce24: Data, sharedKey: Data) -> Data {
        precondition(nonce24.count == 24 && sharedKey.count == 32)
        let nonceBytes = [UInt8](nonce24)
        let subkey = hsalsa20(key: [UInt8](sharedKey), input16: Array(nonceBytes[0..<16]))
        let nonce8 = Array(nonceBytes[16..<24])

        let block0 = salsa20Block(key: subkey, nonce8: nonce8, counter: 0)
        let polyKey = Data(block0[0..<32])

        let plain = [UInt8](plaintext)
        var cipher = [UInt8](repeating: 0, count: plain.count)
        let firstChunk = min(32, plain.count)
        for i in 0..<firstChunk {
            cipher[i] = plain[i] ^ block0[32 + i]
        }
        var offset = firstChunk
        var counter: UInt64 = 1
        while offset < plain.count {
            let ks = salsa20Block(key: subkey, nonce8: nonce8, counter: counter)
            counter += 1
            let take = min(64, plain.count - offset)
            for i in 0..<take {
                cipher[offset + i] = plain[offset + i] ^ ks[i]
            }
            offset += take
        }

        let cipherData = Data(cipher)
        let tag = Poly1305.mac(key: polyKey, message: cipherData)
        var result = Data(capacity: 16 + cipher.count)
        result.append(tag)
        result.append(cipherData)
        return result
    }

    /// XSalsa20-Poly1305 secretbox open: expects 16B Poly1305 tag + ciphertext.
    static func secretboxOpen(box: Data, nonce24: Data, sharedKey: Data) -> Data? {
        guard box.count >= 16, nonce24.count == 24, sharedKey.count == 32 else { return nil }
        let nonceBytes = [UInt8](nonce24)
        let subkey = hsalsa20(key: [UInt8](sharedKey), input16: Array(nonceBytes[0..<16]))
        let nonce8 = Array(nonceBytes[16..<24])

        let block0 = salsa20Block(key: subkey, nonce8: nonce8, counter: 0)
        let polyKey = Data(block0[0..<32])

        let tag = Data(box.prefix(16))
        let ciphertext = Data(box.dropFirst(16))
        let expectedTag = Poly1305.mac(key: polyKey, message: ciphertext)
        guard constantTimeEqual(tag, expectedTag) else { return nil }

        let cipher = [UInt8](ciphertext)
        var plain = [UInt8](repeating: 0, count: cipher.count)
        let firstChunk = min(32, cipher.count)
        for i in 0..<firstChunk {
            plain[i] = cipher[i] ^ block0[32 + i]
        }
        var offset = firstChunk
        var counter: UInt64 = 1
        while offset < cipher.count {
            let ks = salsa20Block(key: subkey, nonce8: nonce8, counter: counter)
            counter += 1
            let take = min(64, cipher.count - offset)
            for i in 0..<take {
                plain[offset + i] = cipher[offset + i] ^ ks[i]
            }
            offset += take
        }
        return Data(plain)
    }

    /// Tailscale wire format: random 24B nonce || 16B Poly1305 tag || ciphertext.
    static func seal(plaintext: Data, sharedKey: Data) -> Data {
        let nonce = CryptoRandom.bytes(24)
        var out = Data(capacity: 24 + 16 + plaintext.count)
        out.append(nonce)
        out.append(secretboxSeal(plaintext: plaintext, nonce24: nonce, sharedKey: sharedKey))
        return out
    }

    /// Opens Tailscale wire format: 24B nonce || 16B Poly1305 tag || ciphertext.
    static func open(sealed: Data, sharedKey: Data) -> Data? {
        guard sealed.count >= 40 else { return nil }
        let nonce = Data(sealed.prefix(24))
        let box = Data(sealed.dropFirst(24))
        return secretboxOpen(box: box, nonce24: nonce, sharedKey: sharedKey)
    }
}

// MARK: - HChaCha20 + XChaCha20-Poly1305 (WireGuard CookieReply)

enum XChaChaPoly {
    private static func hchacha20(key: Data, nonce16: Data) -> Data {
        precondition(key.count == 32 && nonce16.count == 16)
        let k = [UInt8](key)
        let n = [UInt8](nonce16)
        var x: [UInt32] = [
            0x6170_7865, 0x3320_646E, 0x7962_2D32, 0x6B20_6574,
            loadLE32(k, 0), loadLE32(k, 4), loadLE32(k, 8), loadLE32(k, 12),
            loadLE32(k, 16), loadLE32(k, 20), loadLE32(k, 24), loadLE32(k, 28),
            loadLE32(n, 0), loadLE32(n, 4), loadLE32(n, 8), loadLE32(n, 12),
        ]
        @inline(__always)
        func qr(_ a: Int, _ b: Int, _ c: Int, _ d: Int) {
            x[a] &+= x[b]; x[d] = rotl32(x[d] ^ x[a], 16)
            x[c] &+= x[d]; x[b] = rotl32(x[b] ^ x[c], 12)
            x[a] &+= x[b]; x[d] = rotl32(x[d] ^ x[a], 8)
            x[c] &+= x[d]; x[b] = rotl32(x[b] ^ x[c], 7)
        }
        for _ in 0..<10 {
            qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15)
            qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14)
        }
        var out = [UInt8](repeating: 0, count: 32)
        for i in 0..<4 { storeLE32(x[i], into: &out, at: i * 4) }
        for i in 0..<4 { storeLE32(x[12 + i], into: &out, at: 16 + i * 4) }
        return Data(out)
    }

    static func open(ciphertextAndTag: Data, key: Data, nonce24: Data, authenticating aad: Data) throws -> Data {
        guard ciphertextAndTag.count >= 16, key.count == 32, nonce24.count == 24 else {
            throw TailcatError.protocolError("invalid XChaCha20-Poly1305 input")
        }
        let subkey = SymmetricKey(data: hchacha20(key: key, nonce16: Data(nonce24.prefix(16))))
        var chachaNonce = Data([0, 0, 0, 0])
        chachaNonce.append(nonce24.dropFirst(16))
        let ct = ciphertextAndTag.dropLast(16)
        let tag = ciphertextAndTag.suffix(16)
        let sealed = try ChaChaPoly.SealedBox(nonce: ChaChaPoly.Nonce(data: chachaNonce), ciphertext: ct, tag: tag)
        return try ChaChaPoly.open(sealed, using: subkey, authenticating: aad)
    }
}

// MARK: - Tailcat Key & Address Derivations

enum TailcatCrypto {
    /// Derives a node's deterministic Disco private key from its WireGuard node private key,
    /// matching `tailscale/tailcat` `discoPrivateForNode`.
    static func discoPrivateKey(forNodePrivateKey nodePrivateKey: Curve25519.KeyAgreement.PrivateKey) throws -> Curve25519.KeyAgreement.PrivateKey {
        let key = SymmetricKey(data: nodePrivateKey.rawRepresentation)
        let mac = HMAC<SHA256>.authenticationCode(
            for: Data("github.com/tailscale/tailcat disco key v1".utf8),
            using: key
        )
        var raw = Data(mac)
        raw[0] &= 248
        raw[31] = (raw[31] & 127) | 64
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
    }

    /// Derives the 16-byte Tailscale ULA IPv6 address (`fd7a:115c:a1e0::/48` + first 10 bytes of node pubkey),
    /// matching `tailscale/tailcat` `tcAddrForKey`.
    static func tailcatIPv6(forNodePublicKey pubKey: Data) -> [UInt8] {
        precondition(pubKey.count == 32)
        var addr = [UInt8](repeating: 0, count: 16)
        addr[0] = 0xFD
        addr[1] = 0x7A
        addr[2] = 0x11
        addr[3] = 0x5C
        addr[4] = 0xA1
        addr[5] = 0xE0
        for i in 0..<10 {
            addr[6 + i] = pubKey[pubKey.startIndex + i]
        }
        return addr
    }

    /// Encodes a 16-byte IPv6 address into canonical lowercase string form for diagnostics.
    static func formatIPv6(_ bytes: [UInt8]) -> String {
        precondition(bytes.count == 16)
        return stride(from: 0, to: 16, by: 2).map { i in
            String(format: "%x", (UInt16(bytes[i]) << 8) | UInt16(bytes[i + 1]))
        }.joined(separator: ":")
    }
}

// MARK: - TAI64N Timestamp Generator (Strictly Monotonic for WireGuard)

final class TAI64NClock: @unchecked Sendable {
    private let lock = NSLock()
    private var lastSeconds: UInt64 = 0
    private var lastNanos: UInt32 = 0

    func now() -> Data {
        var ts = timespec()
        clock_gettime(CLOCK_REALTIME, &ts)
        var secs = UInt64(bitPattern: Int64(ts.tv_sec)) &+ 0x4000_0000_0000_000A
        var nanos = UInt32(max(0, ts.tv_nsec))

        lock.lock()
        if secs < lastSeconds || (secs == lastSeconds && nanos <= lastNanos) {
            secs = lastSeconds
            if lastNanos >= 999_999_999 {
                secs &+= 1
                nanos = 0
            } else {
                nanos = lastNanos + 1
            }
        }
        lastSeconds = secs
        lastNanos = nanos
        lock.unlock()

        var out = [UInt8](repeating: 0, count: 12)
        for i in 0..<8 {
            out[i] = UInt8(truncatingIfNeeded: secs >> ((7 - i) * 8))
        }
        out[8] = UInt8(truncatingIfNeeded: nanos >> 24)
        out[9] = UInt8(truncatingIfNeeded: nanos >> 16)
        out[10] = UInt8(truncatingIfNeeded: nanos >> 8)
        out[11] = UInt8(truncatingIfNeeded: nanos)
        return Data(out)
    }
}

// MARK: - Hex Codec

extension Data {
    init?(hexString: String) {
        let chars = Array(hexString.utf8)
        guard chars.count % 2 == 0 else { return nil }
        var bytes = [UInt8]()
        bytes.reserveCapacity(chars.count / 2)
        func nibble(_ c: UInt8) -> UInt8? {
            switch c {
            case 48...57: return c - 48
            case 65...70: return c - 55
            case 97...102: return c - 87
            default: return nil
            }
        }
        var i = 0
        while i < chars.count {
            guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
            bytes.append((hi << 4) | lo)
            i += 2
        }
        self.init(bytes)
    }

    var hexString: String {
        let alphabet: [UInt8] = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(count * 2)
        for b in self {
            out.append(alphabet[Int(b >> 4)])
            out.append(alphabet[Int(b & 0x0F)])
        }
        return String(decoding: out, as: UTF8.self)
    }
}
