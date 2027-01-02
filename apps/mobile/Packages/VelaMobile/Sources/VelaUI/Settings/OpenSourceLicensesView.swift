import Foundation

/// Curated open-source credit shown above direct iOS package licenses.
public struct SpecialThanksItem: Decodable, Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let url: String?
    public let license: String?
    public let note: String

    /// Validated HTTPS repository URL (non-HTTPS schemes are rejected).
    public var externalURL: URL? {
        OpenSourceLicensesLoader.validatedHTTPSURL(url)
    }

    /// Returns the localized acknowledgement summary for known curated credits.
    public func localizedNote(
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch id {
        case "pi":
            return VelaL10n.tr(
                "CLI, agent loop, and TUI design alignment (@earendil-works/pi-tui).",
                locale: locale,
                bundle: bundle
            )
        case "herdrCore":
            return VelaL10n.tr(
                "Persistent local and remote SSH terminal session host powering Vela Projects and Agents.",
                locale: locale,
                bundle: bundle
            )
        case "alma":
            return VelaL10n.tr(
                "MIT open-source architecture and remote-screen inspiration.",
                locale: locale,
                bundle: bundle
            )
        default:
            return note
        }
    }
}

/// Direct iOS open-source dependency entry loaded from `open-source-licenses.json`.
public struct OpenSourceLicenseItem: Decodable, Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let name: String
    public let version: String
    public let license: String
    public let category: String
    public let url: String?
    public let description: String?
    public let licenseText: String

    /// Validated HTTPS repository URL (non-HTTPS schemes are rejected).
    public var externalURL: URL? {
        OpenSourceLicensesLoader.validatedHTTPSURL(url)
    }

    /// Prepends `"v"` only for numeric versions so non-numeric labels (e.g. `"Subset"`, `"OFL"`) stay clean.
    public var formattedVersion: String {
        version.first?.isNumber == true ? "v\(version)" : version
    }
}

/// Bundled manifest decoded from `VelaUI`'s `open-source-licenses.json` resource.
public struct OpenSourceLicensesCatalog: Decodable, Sendable, Equatable {
    public let specialThanks: [SpecialThanksItem]
    public let packages: [OpenSourceLicenseItem]
}

public enum OpenSourceLicensesError: Error, LocalizedError, Sendable {
    case resourceMissing
    case decodeFailed(String)

    public var errorDescription: String? {
        switch self {
        case .resourceMissing:
            return "open-source-licenses.json is missing from VelaUI resources."
        case let .decodeFailed(reason):
            return "Failed to decode open-source-licenses.json: \(reason)"
        }
    }
}

/// Loads and filters bundled open-source license metadata without network access.
public enum OpenSourceLicensesLoader {
    public static let resourceName = "open-source-licenses"
    public static let resourceExtension = "json"

    /// Cached default bundled catalog so SwiftUI body re-renders never repeat disk I/O or JSON decoding.
    public static let bundled: Result<OpenSourceLicensesCatalog, Error> = Result {
        try load(from: VelaL10n.resourceBundle)
    }

    static func validatedHTTPSURL(_ raw: String?) -> URL? {
        guard let raw,
              let parsed = URL(string: raw),
              parsed.scheme?.lowercased() == "https",
              parsed.host != nil
        else {
            return nil
        }
        return parsed
    }

    public static func load(
        from bundle: Bundle = VelaL10n.resourceBundle
    ) throws -> OpenSourceLicensesCatalog {
        guard let url = bundle.url(
            forResource: resourceName,
            withExtension: resourceExtension
        ) else {
            throw OpenSourceLicensesError.resourceMissing
        }
        do {
            let data = try Data(contentsOf: url)
            return try JSONDecoder().decode(OpenSourceLicensesCatalog.self, from: data)
        } catch let error as OpenSourceLicensesError {
            throw error
        } catch {
            throw OpenSourceLicensesError.decodeFailed(error.localizedDescription)
        }
    }

    public static func filter(
        packages: [OpenSourceLicenseItem],
        query: String
    ) -> [OpenSourceLicenseItem] {
        let tokens = tokenize(query)
        guard !tokens.isEmpty else { return packages }
        return packages.filter { pkg in
            let haystack = [pkg.name, pkg.license, pkg.version, pkg.description ?? ""]
                .joined(separator: " ")
                .lowercased()
            return tokens.allSatisfy { haystack.contains($0) }
        }
    }

    public static func filter(
        specialThanks: [SpecialThanksItem],
        query: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> [SpecialThanksItem] {
        let tokens = tokenize(query)
        guard !tokens.isEmpty else { return specialThanks }
        return specialThanks.filter { item in
            let note = item.localizedNote(locale: locale, bundle: bundle)
            let haystack = [item.name, item.license ?? "", note, item.note]
                .joined(separator: " ")
                .lowercased()
            return tokens.allSatisfy { haystack.contains($0) }
        }
    }

    private static func tokenize(_ query: String) -> [String] {
        query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
    }
}

#if os(iOS)
import SwiftUI

/// Native iOS 26 Open-Source Licenses & Acknowledgements list (`0 WKWebView`).
public struct OpenSourceLicensesView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL

    @State private var searchText = ""
    private let catalog: OpenSourceLicensesCatalog?
    private let loadError: String?

    public init(bundle: Bundle? = nil) {
        let result: Result<OpenSourceLicensesCatalog, Error>
        if let bundle {
            result = Result { try OpenSourceLicensesLoader.load(from: bundle) }
        } else {
            result = OpenSourceLicensesLoader.bundled
        }
        switch result {
        case let .success(loaded):
            self.catalog = loaded
            self.loadError = nil
        case let .failure(error):
            self.catalog = nil
            self.loadError = error.localizedDescription
        }
    }

    private var filteredThanks: [SpecialThanksItem] {
        guard let catalog else { return [] }
        return OpenSourceLicensesLoader.filter(
            specialThanks: catalog.specialThanks,
            query: searchText,
            locale: locale
        )
    }

    private var filteredPackages: [OpenSourceLicenseItem] {
        guard let catalog else { return [] }
        return OpenSourceLicensesLoader.filter(
            packages: catalog.packages,
            query: searchText
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        List {
            if let loadError {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(VelaL10n.r("Unable to load open-source licenses."))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.blocked)
                        Text(verbatim: loadError)
                            .font(.caption.monospaced())
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .padding(.vertical, 4)
                }
            } else {
                if !filteredThanks.isEmpty {
                    Section(VelaL10n.r("Special Thanks")) {
                        ForEach(filteredThanks) { item in
                            specialThanksRow(item, colors: colors)
                        }
                    }
                }

                Section {
                    if filteredPackages.isEmpty {
                        Text(VelaL10n.r("No matching packages"))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    } else {
                        ForEach(filteredPackages) { pkg in
                            NavigationLink {
                                OpenSourceLicenseDetailView(package: pkg)
                            } label: {
                                packageRow(pkg, colors: colors)
                            }
                            .accessibilityIdentifier("openSourcePackage_\(pkg.name)")
                        }
                    }
                } header: {
                    Text(VelaL10n.r("Open-Source Libraries"))
                } footer: {
                    if !filteredPackages.isEmpty {
                        Text(VelaL10n.r("\(filteredPackages.count) packages"))
                            .font(.caption2.monospaced())
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .navigationTitle(VelaL10n.r("Open-Source Licenses"))
        .navigationBarTitleDisplayMode(.inline)
        .searchable(
            text: $searchText,
            prompt: Text(VelaL10n.r("Filter by package, license, or description…"))
        )
    }

    @ViewBuilder
    private func specialThanksRow(
        _ item: SpecialThanksItem,
        colors: VelaMonoColors
    ) -> some View {
        let content = VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(verbatim: item.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                if let license = item.license {
                    spdxBadge(license, colors: colors)
                }
                Spacer()
                if item.externalURL != nil {
                    Image(systemName: "arrow.up.forward")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            Text(verbatim: item.localizedNote(locale: locale))
                .font(.caption)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)

        if let externalURL = item.externalURL {
            Button {
                openURL(externalURL)
            } label: {
                content
            }
            .accessibilityIdentifier("specialThanks_\(item.id)")
        } else {
            content
                .accessibilityIdentifier("specialThanks_\(item.id)")
        }
    }

    private func packageRow(
        _ pkg: OpenSourceLicenseItem,
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(verbatim: pkg.name)
                    .font(.body.weight(.medium))
                    .foregroundStyle(colors.ink)
                Text(verbatim: pkg.version)
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
                spdxBadge(pkg.license, colors: colors)
            }
            if let description = pkg.description, !description.isEmpty {
                Text(verbatim: description)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }

    private func spdxBadge(_ spdx: String, colors: VelaMonoColors) -> some View {
        Text(verbatim: spdx)
            .font(.caption2.monospaced().weight(.medium))
            .foregroundStyle(colors.inkSecondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(colors.surfaceSubtle, in: Capsule())
    }
}

/// Full verbatim license viewer for a single open-source dependency (`0 WKWebView`).
struct OpenSourceLicenseDetailView: View {
    let package: OpenSourceLicenseItem

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: package.name)
                            .font(.headline)
                            .foregroundStyle(colors.ink)
                        Text(verbatim: package.formattedVersion)
                            .font(.caption.monospaced())
                            .foregroundStyle(colors.inkSecondary)
                        Spacer()
                        Text(verbatim: package.license)
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(colors.surfaceSubtle, in: Capsule())
                    }

                    if let description = package.description, !description.isEmpty {
                        Text(verbatim: description)
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    }

                    HStack(spacing: 10) {
                        VelaCopyFeedbackButton(text: package.licenseText) { copied in
                            Label(
                                copied ? VelaL10n.r("Copied") : VelaL10n.r("Copy license"),
                                systemImage: copied ? "checkmark" : "doc.on.doc"
                            )
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(copied ? colors.live : colors.ink)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(colors.surfaceSubtle, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("copyLicenseTextButton")

                        if let externalURL = package.externalURL {
                            Button {
                                openURL(externalURL)
                            } label: {
                                Label(
                                    VelaL10n.r("Open Repository"),
                                    systemImage: "arrow.up.forward"
                                )
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 7)
                                .background(colors.surfaceSubtle, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("openLicenseRepoButton")
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    colors.surface,
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(colors.hairline, lineWidth: 0.5)
                )

                Text(verbatim: package.licenseText)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(colors.inkSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(
                        colors.surface,
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(colors.hairline, lineWidth: 0.5)
                    )
                    .accessibilityIdentifier("verbatimLicenseText")
            }
            .padding(16)
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationTitle(package.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}
#endif
