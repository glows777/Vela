#if os(iOS)
import Foundation
import VelaProtocol
@testable import VelaUI
import XCTest

@MainActor
enum VelaTestHelpers {
    static func waitUntil(
        timeout: Duration = .seconds(5),
        pollInterval: Duration = .milliseconds(15),
        condition: @MainActor () -> Bool
    ) async throws -> Bool {
        let deadline = ContinuousClock.now + timeout
        while !condition() {
            if ContinuousClock.now >= deadline { return false }
            try await Task.sleep(for: pollInterval)
        }
        return true
    }

    static func connectLoopbackSession(
        port: UInt16,
        token: String,
        label: String,
        timeout: Duration = .seconds(5),
        file: StaticString = #filePath,
        line: UInt = #line
    ) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: label
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.\(label).\(UUID().uuidString)")!
        )
        let connected = try await waitUntil(timeout: timeout) {
            session.connectionStatus.isConnected
        }
        XCTAssertTrue(connected, "BridgeSessionModel should connect to loopback WS", file: file, line: line)
        return session
    }
}
#endif
