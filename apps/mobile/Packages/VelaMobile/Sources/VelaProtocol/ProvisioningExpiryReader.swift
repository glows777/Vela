import Foundation

public struct ProvisioningExpiryInfo: Sendable, Equatable {
    public var expirationDate: Date
    public var creationDate: Date?
    public var profileName: String?
    public var teamName: String?

    public init(
        expirationDate: Date,
        creationDate: Date? = nil,
        profileName: String? = nil,
        teamName: String? = nil
    ) {
        self.expirationDate = expirationDate
        self.creationDate = creationDate
        self.profileName = profileName
        self.teamName = teamName
    }

    /// Remaining seconds until expiration (negative if already expired).
    public func timeRemaining(from now: Date = Date()) -> TimeInterval {
        expirationDate.timeIntervalSince(now)
    }

    /// Whole days remaining (clamped at 0 once expired).
    public func daysRemaining(from now: Date = Date()) -> Int {
        let seconds = timeRemaining(from: now)
        guard seconds > 0 else { return 0 }
        return Int(floor(seconds / 86_400))
    }

    /// Whole hours remaining (clamped at 0 once expired).
    public func hoursRemaining(from now: Date = Date()) -> Int {
        let seconds = timeRemaining(from: now)
        guard seconds > 0 else { return 0 }
        return Int(floor(seconds / 3_600))
    }

    public func isExpired(at now: Date = Date()) -> Bool {
        timeRemaining(from: now) <= 0
    }

    /// True when 24 hours or fewer remain before the personal signing profile expires.
    public func isExpiringSoon(at now: Date = Date()) -> Bool {
        timeRemaining(from: now) <= 86_400
    }

    public func formattedCountdown(from now: Date = Date()) -> String {
        if isExpired(at: now) {
            return "Expired"
        }
        let days = daysRemaining(from: now)
        if days >= 1 {
            return "\(days)d left"
        }
        let hours = max(1, hoursRemaining(from: now))
        return "\(hours)h left"
    }
}

public enum ProvisioningExpiryError: Error, LocalizedError, Sendable, Equatable {
    case missingPlistEnvelope
    case invalidPlistFormat(String)
    case missingExpirationDate

    public var errorDescription: String? {
        switch self {
        case .missingPlistEnvelope:
            return "Provisioning profile does not contain an XML property list envelope."
        case .invalidPlistFormat(let detail):
            return "Failed to parse embedded provisioning profile plist: \(detail)"
        case .missingExpirationDate:
            return "Embedded provisioning profile is missing ExpirationDate."
        }
    }
}

/// Reads Apple provisioning profile expiration metadata from `embedded.mobileprovision`.
public enum ProvisioningExpiryReader {
    private static let plistOpenTag = Data("<plist".utf8)
    private static let xmlHeaderTag = Data("<?xml".utf8)
    private static let plistCloseTag = Data("</plist>".utf8)

    /// Reads `embedded.mobileprovision` from `bundle`.
    /// Returns `nil` cleanly when the resource is absent (for example on iOS Simulator).
    public static func read(from bundle: Bundle = .main) throws -> ProvisioningExpiryInfo? {
        guard let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision") else {
            return nil
        }
        let data = try Data(contentsOf: url)
        return try parse(data: data)
    }

    /// Extracts and parses the XML plist embedded inside a CMS-signed `.mobileprovision` blob.
    public static func parse(data: Data) throws -> ProvisioningExpiryInfo {
        let startRange = data.range(of: xmlHeaderTag) ?? data.range(of: plistOpenTag)
        guard let startRange,
            let endRange = data.range(of: plistCloseTag, in: startRange.lowerBound..<data.endIndex)
        else {
            throw ProvisioningExpiryError.missingPlistEnvelope
        }

        let plistData = data[startRange.lowerBound..<endRange.upperBound]
        let parsed: Any
        do {
            parsed = try PropertyListSerialization.propertyList(
                from: Data(plistData),
                options: [],
                format: nil
            )
        } catch {
            throw ProvisioningExpiryError.invalidPlistFormat(error.localizedDescription)
        }

        guard let dictionary = parsed as? [String: Any] else {
            throw ProvisioningExpiryError.invalidPlistFormat("Root object is not a dictionary.")
        }

        guard let expirationDate = dictionary["ExpirationDate"] as? Date else {
            throw ProvisioningExpiryError.missingExpirationDate
        }

        return ProvisioningExpiryInfo(
            expirationDate: expirationDate,
            creationDate: dictionary["CreationDate"] as? Date,
            profileName: dictionary["Name"] as? String,
            teamName: dictionary["TeamName"] as? String
        )
    }
}
