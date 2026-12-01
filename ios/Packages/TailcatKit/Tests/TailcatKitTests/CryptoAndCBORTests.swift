import CryptoKit
import Foundation
@testable import TailcatKit
import XCTest

final class CryptoAndCBORTests: XCTestCase {

    // MARK: - BLAKE2s (RFC 7693)

    func testBLAKE2s256OfficialTestVectors() {
        // RFC 7693 / BLAKE2 official vectors
        let empty = BLAKE2s.hash256(Data())
        XCTAssertEqual(empty.hexString, "69217a3079908094e11121d042354a7c1f55b6482ca1a51e1b250dfd1ed0eef9")

        let abc = BLAKE2s.hash256(Data("abc".utf8))
        XCTAssertEqual(abc.hexString, "508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982")

        // Multi-block input (>64 bytes)
        let longInput = Data(repeating: 0x61, count: 130)
        var streaming = BLAKE2s(outLen: 32)
        streaming.update(longInput.prefix(50))
        streaming.update(longInput.dropFirst(50))
        XCTAssertEqual(streaming.finalize(), BLAKE2s.hash256(longInput))
    }

    func testBLAKE2sKeyed128AndWireGuardInitialHash() {
        // Verify WireGuard InitialChainKey & InitialHash constants match wireguard-go
        // BLAKE2s-256("Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s")
        XCTAssertEqual(
            WireGuardSession.initialChainKey.hexString,
            "60e26daef327efc02ec335e2a025d2d016eb4206f87277f52d38d1988b78cd36"
        )
        // BLAKE2s-256(InitialChainKey || "WireGuard v1 zx2c4 Jason@zx2c4.com")
        XCTAssertEqual(
            WireGuardSession.initialHash.hexString,
            "2211b361081ac566691243db458ad5322d9c6c662293e8b70ee19c65ba079ef3"
        )

        // Keyed BLAKE2s-128 deterministic & non-empty
        let key = Data(0..<32)
        let mac1 = BLAKE2s.keyed128(key: key, message: Data("hello".utf8))
        let mac2 = BLAKE2s.keyed128(key: key, message: Data("hello!".utf8))
        XCTAssertEqual(mac1.count, 16)
        XCTAssertNotEqual(mac1, mac2)
    }

    // MARK: - Poly1305 (RFC 8439 Section 2.5.2)

    func testPoly1305RFC8439TestVector() {
        let key = Data(hexString: "85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b")!
        let msg = Data("Cryptographic Forum Research Group".utf8)
        let tag = Poly1305.mac(key: key, message: msg)
        XCTAssertEqual(tag.hexString, "a8061dc1305136c6c22b8baf0c0127a9")
    }

    // MARK: - NaCl crypto_box (Official NaCl / libsodium vector)

    func testNaClBoxOfficialVectorAndRoundTrip() throws {
        // Official NaCl test vector (Alice -> Bob)
        let aliceSk = Data(hexString: "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")!
        let bobPk = Data(hexString: "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f")!
        let nonce = Data(hexString: "69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37")!
        let plaintext = Data(hexString:
            "be075fc53c81f2d5cf141316ebeb0c7b5228c52a4c62cbd44b66849b64244ffce5ecbaaf33bd751a1ac728d45e6c61296cdc3c01233561f41db66cce314adb310e3be8250c46f06dceea3a7fa1348057e2f6556ad6b1318a024a838f21af1fde048977eb48f59ffd4924ca1c60902e52f0a089bc76897040e082f937763848645e0705"
        )!
        let expectedBox = Data(hexString:
            "f3ffc7703f9400e52a7dfb4b3d3305d98e993b9f48681273c29650ba32fc76ce48332ea7164d96a4476fb8c531a1186ac0dfc17c98dce87b4da7f011ec48c97271d2c20f9b928fe2270d6fb863d51738b48eeee314a7cc8ab932164548e526ae90224368517acfeabd6bb3732bc0e9da99832b61ca01b6de56244a9e88d5f9b37973f622a43d14a6599b1f654cb45a74e355a5"
        )!

        let aliceKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: aliceSk)
        let shared = try NaClBox.precomputeSharedKey(privateKey: aliceKey, peerPublicKey: bobPk)
        let sealed = NaClBox.secretboxSeal(plaintext: plaintext, nonce24: nonce, sharedKey: shared)
        XCTAssertEqual(sealed, expectedBox)

        let opened = NaClBox.secretboxOpen(box: sealed, nonce24: nonce, sharedKey: shared)
        XCTAssertEqual(opened, plaintext)

        // Tamper detection
        var tampered = sealed
        tampered[0] ^= 0x01
        XCTAssertNil(NaClBox.secretboxOpen(box: tampered, nonce24: nonce, sharedKey: shared))
    }

    // MARK: - Tailcat Address CBOR Parsing (Upstream AddressTests vectors)

    func testParseUpstreamTailcatAddresses() throws {
        let readmeAddr = "tcomFwWCCcjS5nKNqAod034nWoJZW0LZqDhhC8U_dKdnDRYQ8uNGFpGQEu"
        let resolvedAddr = "tcomFwWCCcjS5nKNqAod034nWoJZW0LZqDhhC8U_dKdnDRYQ8uNGFygaFhToGjYWhudGMzMDJhLmlwbi5kZXZhNG0yMDguMTExLjM5LjM4YTZzMjYwNzpmNzQwOjA6M2Y6OjcyMA"
        let expectedKey = "nodekey:9c8d2e6728da80a1dd37e275a82595b42d9a838610bc53f74a7670d1610f2e34"

        let a1 = try XCTUnwrap(TailcatAddress(rawValue: readmeAddr))
        let info1 = try a1.parse()
        XCTAssertEqual(info1.serverPublicKey.rawValue, expectedKey)
        XCTAssertEqual(info1.regionID, 302)
        XCTAssertEqual(info1.relayHosts, [])

        let a2 = try XCTUnwrap(TailcatAddress(rawValue: resolvedAddr))
        let info2 = try a2.parse()
        XCTAssertEqual(info2.serverPublicKey.rawValue, expectedKey)
        XCTAssertNil(info2.regionID)
        XCTAssertEqual(info2.relayHosts, ["tc302a.ipn.dev"])

        // Round-trip wire encoding
        let wire = try a2.decodeWire()
        let reencoded = try TailcatAddress.encodeWire(wire)
        let reparsed = try reencoded.decodeWire()
        XCTAssertEqual(reparsed.serverPublicKey, wire.serverPublicKey)
        XCTAssertEqual(reparsed.regions.first?.nodes.first?.hostName, "tc302a.ipn.dev")
    }

    func testInvalidAddressesRejected() {
        XCTAssertNil(TailcatAddress(rawValue: "nope"))
        XCTAssertNil(TailcatAddress(rawValue: "tc"))
        let bad = TailcatAddress(rawValue: "tcgarbage")!
        XCTAssertThrowsError(try bad.parse()) { error in
            guard case TailcatError.invalidAddress = error else {
                return XCTFail("expected invalidAddress, got \(error)")
            }
        }
    }

    func testIdentityGenerateAndValidate() throws {
        let id = try Identity.generate()
        let roundTrip = try Identity(json: id.json)
        XCTAssertEqual(id, roundTrip)
        XCTAssertTrue(id.publicKey.rawValue.hasPrefix("nodekey:"))
    }

    // MARK: - WireGuard Session Replay Filter & TAI64N

    func testTAI64NStrictlyMonotonic() {
        let clock = TAI64NClock()
        var prev = clock.now()
        for _ in 0..<200 {
            let next = clock.now()
            XCTAssertEqual(next.count, 12)
            XCTAssertTrue(next.lexicographicallyPrecedes(prev) == false && next != prev)
            prev = next
        }
    }

    func testWireGuardReplayWindow() {
        var filter = WireGuardSession.ReplayFilter()
        XCTAssertTrue(filter.accept(0))
        XCTAssertFalse(filter.accept(0))
        XCTAssertTrue(filter.accept(10))
        XCTAssertTrue(filter.accept(5))
        XCTAssertFalse(filter.accept(5))
        XCTAssertTrue(filter.accept(3000))
        XCTAssertFalse(filter.accept(100)) // outside 2048 window
        XCTAssertTrue(filter.accept(2999))
    }

    func testTailcatIPv6Derivation() {
        let pub = Data(hexString: "9c8d2e6728da80a1dd37e275a82595b42d9a838610bc53f74a7670d1610f2e34")!
        let ipv6 = TailcatCrypto.tailcatIPv6(forNodePublicKey: pub)
        XCTAssertEqual(ipv6.prefix(6), [0xFD, 0x7A, 0x11, 0x5C, 0xA1, 0xE0])
        XCTAssertEqual(Array(ipv6.dropFirst(6)), Array(pub.prefix(10)))
    }
}
