import Foundation
import Testing
@testable import VelaProtocol

@Suite("Provisioning Profile Expiry Reader")
struct ProvisioningExpiryTests {
    private func makeSyntheticMobileProvision(expirationISO: String, includeExpiration: Bool = true) -> Data {
        let prefix = Data([0x30, 0x82, 0x10, 0x00, 0x06, 0x09, 0x2A, 0x86, 0x48])
        let expirationEntry = includeExpiration
            ? """
              <key>ExpirationDate</key>
              <date>\(expirationISO)</date>
            """
            : ""
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>CreationDate</key>
          <date>2026-12-14T00:00:00Z</date>
          \(expirationEntry)
          <key>Name</key>
          <string>iOS Team Provisioning Profile: si.velab.Vela</string>
          <key>TeamName</key>
          <string>Personal Signing Team</string>
        </dict>
        </plist>
        """
        let suffix = Data([0xA0, 0x82, 0x02, 0x11, 0xDE, 0xAD, 0xBE, 0xEF])
        var blob = Data()
        blob.append(prefix)
        blob.append(Data(plist.utf8))
        blob.append(suffix)
        return blob
    }

    @Test("Extracts ExpirationDate and computes days/hours countdown from CMS-wrapped plist")
    func parsesSyntheticMobileProvision() throws {
        let blob = makeSyntheticMobileProvision(expirationISO: "2026-12-21T12:00:00Z")
        let info = try ProvisioningExpiryReader.parse(data: blob)

        let expectedExpiry = try #require(ISO8601DateFormatter().date(from: "2026-12-21T12:00:00Z"))
        #expect(info.expirationDate == expectedExpiry)
        #expect(info.profileName == "iOS Team Provisioning Profile: si.velab.Vela")
        #expect(info.teamName == "Personal Signing Team")

        let fiveDaysEarlier = expectedExpiry.addingTimeInterval(-(5 * 86_400 + 3_600))
        #expect(info.daysRemaining(from: fiveDaysEarlier) == 5)
        #expect(!info.isExpiringSoon(at: fiveDaysEarlier))
        #expect(!info.isExpired(at: fiveDaysEarlier))
        #expect(info.formattedCountdown(from: fiveDaysEarlier) == "5d left")

        let twelveHoursEarlier = expectedExpiry.addingTimeInterval(-12 * 3_600)
        #expect(info.daysRemaining(from: twelveHoursEarlier) == 0)
        #expect(info.hoursRemaining(from: twelveHoursEarlier) == 12)
        #expect(info.isExpiringSoon(at: twelveHoursEarlier))
        #expect(info.formattedCountdown(from: twelveHoursEarlier) == "12h left")

        let pastExpiry = expectedExpiry.addingTimeInterval(60)
        #expect(info.isExpired(at: pastExpiry))
        #expect(info.daysRemaining(from: pastExpiry) == 0)
        #expect(info.formattedCountdown(from: pastExpiry) == "Expired")
    }

    @Test("Returns nil cleanly when embedded.mobileprovision is absent (Simulator/test bundle)")
    func missingBundleResourceReturnsNil() throws {
        let result = try ProvisioningExpiryReader.read(from: .main)
        #expect(result == nil)
    }

    @Test("Fails loudly on corrupted or incomplete provisioning profile blobs")
    func failsLoudlyOnInvalidProfiles() {
        #expect(throws: ProvisioningExpiryError.missingPlistEnvelope) {
            _ = try ProvisioningExpiryReader.parse(data: Data([0x01, 0x02, 0x03, 0x04]))
        }

        let missingDateBlob = makeSyntheticMobileProvision(
            expirationISO: "2026-12-21T12:00:00Z",
            includeExpiration: false
        )
        #expect(throws: ProvisioningExpiryError.missingExpirationDate) {
            _ = try ProvisioningExpiryReader.parse(data: missingDateBlob)
        }
    }
}
