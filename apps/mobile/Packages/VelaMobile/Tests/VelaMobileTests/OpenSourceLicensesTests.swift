import Foundation
import Testing
@testable import VelaUI

@Suite("Open-Source Licenses Manifest & Filtering")
struct OpenSourceLicensesTests {

    @Test("Loads bundled open-source-licenses.json from Bundle.module with valid iOS dependencies, bundled Barlow font, and Special Thanks")
    func decodesBundledManifest() throws {
        let catalog = try OpenSourceLicensesLoader.load(from: VelaL10n.resourceBundle)

        #expect(catalog.packages.map(\.name) == ["Barlow", "SwiftTerm", "Textual", "WebRTC"])
        #expect(catalog.specialThanks.map(\.id) == ["pi", "herdrCore", "alma"])

        let barlow = try #require(catalog.packages.first { $0.name == "Barlow" })
        #expect(barlow.license == "OFL-1.1")
        #expect(barlow.category == "fonts")
        #expect(barlow.licenseText.contains("SIL OPEN FONT LICENSE Version 1.1"))

        for pkg in catalog.packages {
            #expect(!pkg.version.isEmpty)
            #expect(!pkg.license.isEmpty)
            #expect(pkg.licenseText.trimmingCharacters(in: .whitespacesAndNewlines).count > 100)
            #expect(pkg.externalURL?.scheme == "https")
        }

        let pi = try #require(catalog.specialThanks.first { $0.id == "pi" })
        #expect(pi.externalURL?.absoluteString == "https://github.com/earendil-works/pi")
        #expect(pi.license == "MIT")

        let herdr = try #require(catalog.specialThanks.first { $0.id == "herdrCore" })
        #expect(herdr.externalURL == nil)

        let alma = try #require(catalog.specialThanks.first { $0.id == "alma" })
        #expect(alma.externalURL?.absoluteString == "https://github.com/yetone/alma")
    }

    @Test("Filters packages and Special Thanks across name, SPDX license, version, and localized notes")
    func filtersCatalogEntries() throws {
        let catalog = try OpenSourceLicensesLoader.load(from: VelaL10n.resourceBundle)

        #expect(OpenSourceLicensesLoader.filter(packages: catalog.packages, query: "").count == catalog.packages.count)

        let bsdHits = OpenSourceLicensesLoader.filter(packages: catalog.packages, query: "BSD-3-Clause")
        #expect(bsdHits.map(\.name) == ["WebRTC"])

        let termHits = OpenSourceLicensesLoader.filter(packages: catalog.packages, query: "terminal swiftterm")
        #expect(termHits.map(\.name) == ["SwiftTerm"])

        let noneHits = OpenSourceLicensesLoader.filter(packages: catalog.packages, query: "nonexistent-pkg-xyz")
        #expect(noneHits.isEmpty)

        let almaThanks = OpenSourceLicensesLoader.filter(
            specialThanks: catalog.specialThanks,
            query: "alma",
            locale: Locale(identifier: "en")
        )
        #expect(almaThanks.map(\.id) == ["alma"])

        try LocalizationTests.withCompiledVelaUIBundle { bundle in
            let zhThanks = OpenSourceLicensesLoader.filter(
                specialThanks: catalog.specialThanks,
                query: "持久化终端",
                locale: Locale(identifier: "zh-Hans"),
                bundle: bundle
            )
            #expect(zhThanks.map(\.id) == ["herdrCore"])
        }
    }

    @Test("Formats version badges with v prefix only for numeric versions")
    func formatsVersionPrefixConditionally() {
        let numeric = OpenSourceLicenseItem(
            id: "ios:SwiftTerm",
            name: "SwiftTerm",
            version: "1.18.0",
            license: "MIT",
            category: "ios",
            url: nil,
            description: nil,
            licenseText: "MIT"
        )
        let nonNumeric = OpenSourceLicenseItem(
            id: "ios:Font",
            name: "Font",
            version: "Subset",
            license: "OFL-1.1",
            category: "fonts",
            url: nil,
            description: nil,
            licenseText: "OFL"
        )
        #expect(numeric.formattedVersion == "v1.18.0")
        #expect(nonNumeric.formattedVersion == "Subset")
    }

    @Test("Rejects non-HTTPS external URLs on license entries")
    func rejectsUnsafeSchemes() {
        let unsafeItem = OpenSourceLicenseItem(
            id: "ios:Bad",
            name: "Bad",
            version: "1.0.0",
            license: "MIT",
            category: "ios",
            url: "javascript:alert(1)",
            description: nil,
            licenseText: "MIT License"
        )
        #expect(unsafeItem.externalURL == nil)
    }

    @Test("Localizes Open-Source Licenses strings in both en and zh-Hans via Bundle.module")
    func localizesStringsBilingually() throws {
        try LocalizationTests.withCompiledVelaUIBundle { bundle in
            let enTitle = VelaL10n.tr("Open-Source Licenses", locale: Locale(identifier: "en"), bundle: bundle)
            let zhTitle = VelaL10n.tr("Open-Source Licenses", locale: Locale(identifier: "zh-Hans"), bundle: bundle)
            #expect(enTitle == "Open-Source Licenses")
            #expect(zhTitle == "开源许可")

            let zhThanks = VelaL10n.tr("Special Thanks", locale: Locale(identifier: "zh-Hans"), bundle: bundle)
            #expect(zhThanks == "特别致谢")
        }
    }
}
