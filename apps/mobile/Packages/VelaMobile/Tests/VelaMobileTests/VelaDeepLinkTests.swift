import Foundation
import Testing
@testable import VelaProtocol

@Suite("Vela Deep Link & Bridge Endpoint Normalization")
struct VelaDeepLinkTests {
    @Test("Parses https vela://pair URI and converts to wss /v1/ws and https /v1/health")
    func parseHTTPSPairLink() throws {
        let uri = "vela://pair?url=https%3A%2F%2Fbridge.example.test%3A8443%2F&token=tok_256bit_sample&name=Studio%20Host"
        let link = try VelaDeepLink.parse(uri)

        guard case .pair(let payload) = link else {
            Issue.record("Expected .pair link")
            return
        }
        #expect(payload.name == "Studio Host")
        #expect(payload.token == "tok_256bit_sample")
        #expect(payload.endpoint.baseURL.absoluteString == "https://bridge.example.test:8443")
        #expect(payload.endpoint.healthURL.absoluteString == "https://bridge.example.test:8443/v1/health")
        #expect(payload.endpoint.webSocketURL.absoluteString == "wss://bridge.example.test:8443/v1/ws")
    }

    @Test("Normalizes http URLs and strips redundant /v1/ws or /v1/health suffixes")
    func normalizeHTTPEndpoints() throws {
        let wsSuffix = try BridgeEndpoint.normalize(urlString: "http://198.51.100.10:4747/v1/ws/")
        #expect(wsSuffix.baseURL.absoluteString == "http://198.51.100.10:4747")
        #expect(wsSuffix.healthURL.absoluteString == "http://198.51.100.10:4747/v1/health")
        #expect(wsSuffix.webSocketURL.absoluteString == "ws://198.51.100.10:4747/v1/ws")

        let healthSuffix = try BridgeEndpoint.normalize(urlString: "https://bridge.example.test/subpath/v1/health")
        #expect(healthSuffix.baseURL.absoluteString == "https://bridge.example.test/subpath")
        #expect(healthSuffix.healthURL.absoluteString == "https://bridge.example.test/subpath/v1/health")
        #expect(healthSuffix.webSocketURL.absoluteString == "wss://bridge.example.test/subpath/v1/ws")
    }

    @Test("Defaults missing host name to normalized URL host")
    func pairDefaultsHostName() throws {
        let link = try VelaDeepLink.parse("vela://pair?url=https%3A%2F%2Fbridge.example.test&token=abc123")
        guard case .pair(let payload) = link else {
            Issue.record("Expected .pair link")
            return
        }
        #expect(payload.name == "bridge.example.test")
    }

    @Test("Parses local and percent-encoded remote vela://terminal addresses")
    func parseTerminalLinks() throws {
        #expect(try VelaDeepLink.parse("vela://terminal/t9x") == .terminal(address: "t9x"))
        #expect(try VelaDeepLink.parse("vela://terminal/remote-mac%2Ft9x") == .terminal(address: "remote-mac/t9x"))
        #expect(try VelaDeepLink.parse("vela://terminal/remote-mac/t9x") == .terminal(address: "remote-mac/t9x"))
    }

    @Test("Rejects invalid schemes, malformed URLs, embedded credentials, and empty tokens")
    func rejectsInvalidLinks() {
        #expect(throws: VelaDeepLinkError.unsupportedScheme("https")) {
            _ = try VelaDeepLink.parse("https://bridge.example.test/pair")
        }
        #expect(throws: VelaDeepLinkError.unknownRoute("settings")) {
            _ = try VelaDeepLink.parse("vela://settings/general")
        }
        #expect(throws: VelaDeepLinkError.emptyToken) {
            _ = try VelaDeepLink.parse("vela://pair?url=https%3A%2F%2Fbridge.example.test&token=%20%20")
        }
        #expect(throws: VelaDeepLinkError.unsupportedBridgeScheme("ftp")) {
            _ = try VelaDeepLink.parse("vela://pair?url=ftp%3A%2F%2Fbridge.example.test&token=secret")
        }
        #expect(throws: VelaDeepLinkError.unsupportedBridgeScheme("ws")) {
            _ = try BridgeEndpoint.normalize(urlString: "ws://bridge.example.test:4747")
        }
        #expect(throws: VelaDeepLinkError.embeddedCredentialsNotAllowed) {
            _ = try BridgeEndpoint.normalize(urlString: "https://user:pass@bridge.example.test")
        }
        #expect(throws: VelaDeepLinkError.missingBridgeURL) {
            _ = try BridgeEndpoint.normalize(urlString: "   ")
        }
        #expect(throws: VelaDeepLinkError.missingTerminalAddress) {
            _ = try VelaDeepLink.parse("vela://terminal/")
        }
        #expect(throws: VelaDeepLinkError.malformedURI("vela://terminal/%ZZ")) {
            _ = try VelaDeepLink.parse("vela://terminal/%ZZ")
        }
    }
}
