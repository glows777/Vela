import Foundation
import os

#if canImport(Security)
import Security
#endif

public struct BridgeCredentials: Codable, Sendable, Equatable {
    public var baseURL: URL
    public var token: String
    public var name: String
    public var pairedAt: Date

    public init(baseURL: URL, token: String, name: String, pairedAt: Date = Date()) {
        self.baseURL = baseURL
        self.token = token
        self.name = name
        self.pairedAt = pairedAt
    }

    public func normalizedEndpoint() throws -> BridgeEndpoint {
        try BridgeEndpoint.normalize(url: baseURL)
    }
}

public protocol BridgeCredentialStore: Sendable {
    func load() throws -> BridgeCredentials?
    func save(_ credentials: BridgeCredentials) throws
    func clear() throws
}

public enum BridgeCredentialStoreError: Error, LocalizedError, Sendable, Equatable {
    case keychainFailure(operation: String, status: Int32)
    case corruptedRecord(String)

    public var errorDescription: String? {
        switch self {
        case .keychainFailure(let operation, let status):
            return "Keychain \(operation) failed with OSStatus \(status)."
        case .corruptedRecord(let detail):
            return "Stored Bridge credentials are unreadable: \(detail)"
        }
    }
}

/// Thread-safe in-memory credential store for tests and SwiftUI previews.
public final class InMemoryCredentialStore: BridgeCredentialStore, Sendable {
    private let state: OSAllocatedUnfairLock<BridgeCredentials?>

    public init(initial: BridgeCredentials? = nil) {
        self.state = OSAllocatedUnfairLock(initialState: initial)
    }

    public func load() throws -> BridgeCredentials? {
        state.withLock { $0 }
    }

    public func save(_ credentials: BridgeCredentials) throws {
        state.withLock { $0 = credentials }
    }

    public func clear() throws {
        state.withLock { $0 = nil }
    }
}

#if canImport(Security)
/// Keychain-backed credential store pinned to this device (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
public struct KeychainCredentialStore: BridgeCredentialStore, Sendable {
    public let service: String
    public let account: String

    public init(
        service: String = "si.velab.Vela.bridge",
        account: String = "primary"
    ) {
        self.service = service
        self.account = account
    }

    public func load() throws -> BridgeCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw BridgeCredentialStoreError.keychainFailure(operation: "read", status: status)
        }
        guard let data = result as? Data else {
            throw BridgeCredentialStoreError.corruptedRecord("Keychain item did not contain raw data.")
        }
        do {
            return try JSONDecoder().decode(BridgeCredentials.self, from: data)
        } catch {
            throw BridgeCredentialStoreError.corruptedRecord(error.localizedDescription)
        }
    }

    public func save(_ credentials: BridgeCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let matchQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]

        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]

        let updateStatus = SecItemUpdate(matchQuery as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }

        if updateStatus == errSecItemNotFound {
            var addQuery = matchQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus == errSecSuccess {
                return
            }
            if addStatus == errSecDuplicateItem {
                let retryStatus = SecItemUpdate(matchQuery as CFDictionary, attributesToUpdate as CFDictionary)
                guard retryStatus == errSecSuccess else {
                    throw BridgeCredentialStoreError.keychainFailure(
                        operation: "update-after-duplicate",
                        status: retryStatus
                    )
                }
                return
            }
            throw BridgeCredentialStoreError.keychainFailure(operation: "add", status: addStatus)
        }

        throw BridgeCredentialStoreError.keychainFailure(operation: "update", status: updateStatus)
    }

    public func clear() throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw BridgeCredentialStoreError.keychainFailure(operation: "delete", status: status)
        }
    }
}
#endif
