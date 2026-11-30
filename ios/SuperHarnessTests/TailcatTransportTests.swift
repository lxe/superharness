import XCTest
@testable import SuperHarness

final class TailcatTransportTests: XCTestCase {

    func testPairingLinkParsesTailcatAddressWithHosts() throws {
        let raw = "superharness://pair?v=1&name=Workstation&id=host-123&port=47890&code=654321&hosts=100.76.24.95,192.168.0.10&tc=tcABC123XYZ"
        let link = try PairingLink.parse(raw).get()
        XCTAssertEqual(link.hostId, "host-123")
        XCTAssertEqual(link.hostName, "Workstation")
        XCTAssertEqual(link.port, 47890)
        XCTAssertEqual(link.code, "654321")
        XCTAssertEqual(link.hosts, ["100.76.24.95", "192.168.0.10"])
        XCTAssertEqual(link.tailcatAddress, "tcABC123XYZ")
    }

    func testPairingLinkAcceptsTailcatOnlyWithoutDirectHosts() throws {
        let raw = "superharness://pair?v=1&name=Workstation&id=host-123&port=47890&code=654321&hosts=&tc=tcONLY999"
        let link = try PairingLink.parse(raw).get()
        XCTAssertTrue(link.hosts.isEmpty)
        XCTAssertEqual(link.tailcatAddress, "tcONLY999")
    }

    func testMobileTransportClassifiesTailscaleLoopbackAndLan() {
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://100.76.24.95:47890")!), .tailscale)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://workstation.tail1234.ts.net:47890")!), .tailscale)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://127.0.0.1:51234")!), .tailcat)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://192.168.0.10:47890")!), .lan)
        XCTAssertEqual(MobileTransport.tailscale.label, "Tailscale")
        XCTAssertEqual(MobileTransport.tailcat.label, "Tailcat")
        XCTAssertEqual(MobileTransport.lan.label, "LAN")
    }

    func testPairedMachineDefaultsToTailcatWhenConfiguredAndRoundTripsCodable() throws {
        let machine = PairedMachine(
            id: "host-1",
            name: "Arch Box",
            urlString: "http://192.168.0.10:47890",
            tailcatAddress: "tcDEMOADDRESS",
            remotePort: 47890,
            candidateURLs: ["http://100.76.24.95:47890", "http://192.168.0.10:47890"],
            transport: .tailcat
        )
        XCTAssertEqual(machine.effectiveTransport, .tailcat)
        XCTAssertEqual(machine.address, "Tailcat encrypted tunnel")

        let encoded = PairedMachines.encode([machine])
        let decoded = PairedMachines.decode(encoded)
        XCTAssertEqual(decoded, [machine])

        let tsMachine = PairedMachine(
            id: "host-2",
            name: "MacBook",
            urlString: "http://100.102.186.121:47890",
            tailcatAddress: "tcMACADDRESS",
            remotePort: 47890,
            transport: .tailscale
        )
        XCTAssertEqual(tsMachine.effectiveTransport, .tailscale)
        XCTAssertEqual(tsMachine.address, "100.102.186.121:47890")
    }

    func testLiveTailcatLoopbackProxyWhenEnvProvided() async throws {
        guard let tcAddr = ProcessInfo.processInfo.environment["SH_E2E_TAILCAT_ADDR"], !tcAddr.isEmpty else {
            return
        }
        let port = UInt16(ProcessInfo.processInfo.environment["SH_E2E_TAILCAT_PORT"] ?? "47890") ?? 47890
        let proxy = TailcatLoopbackProxy(tailcatAddress: tcAddr, remotePort: port)
        let localURL = try await proxy.start()
        defer {
            Task { await proxy.stop() }
        }

        let service = HTTPPairingService(infoTimeout: 15)
        let info = try await service.info(baseURL: localURL)
        XCTAssertTrue(info.ok)
        XCTAssertEqual(info.detectedTransport, .tailcat)
        XCTAssertFalse((info.hostId ?? "").isEmpty)
    }
}
