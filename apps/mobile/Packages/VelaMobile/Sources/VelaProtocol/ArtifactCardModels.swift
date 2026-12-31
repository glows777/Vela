import Foundation

// MARK: - Canonical Artifact Card Models (Host-Projected `CanonicalDisplayArtifactCard`)

/// Kind of artifact represented by a native iOS 26 Artifact Card (zero `WKWebView`).
/// Single source of truth generated from Desktop `CanonicalDisplayArtifactKind`.
public typealias ArtifactCardKind = CanonicalDisplayArtifactKind

extension CanonicalDisplayArtifactKind: CaseIterable {
    public static var allCases: [CanonicalDisplayArtifactKind] {
        [
            .html, .svg, .jsx, .tsx, .mermaid, .markdown, .image,
            .pdf, .spreadsheet, .document, .presentation, .archive,
            .openArtifacts, .mcpApp, .code,
        ]
    }

    /// True when the artifact requires a desktop/web runtime or rich desktop viewer
    /// and should show the "Open on Desktop for interactive preview" guidance on iOS 26.
    public var prefersDesktopInteractivePreview: Bool {
        switch self {
        case .html, .svg, .jsx, .tsx, .mermaid, .openArtifacts, .mcpApp,
             .pdf, .spreadsheet, .document, .presentation, .archive:
            return true
        case .markdown, .image, .code:
            return false
        }
    }
}

/// Native iOS 26 Artifact Card payload bound directly from host-projected
/// `CanonicalDisplayArtifactCard` wire payloads (or client crash-guard fence offloads).
public struct CanonicalArtifactCard: Codable, Sendable, Equatable, Identifiable {
    public var id: String { artifactId }

    public var artifactId: String
    public var kind: ArtifactCardKind
    public var title: String
    public var language: String
    public var lineCount: Int
    public var byteLength: Int

    public var source: String?
    public var referenceUrl: String?
    public var workspacePath: String?
    public var mcpServer: String?
    public var mcpTool: String?
    public var resourceUri: String?
    public var isStreaming: Bool

    public init(
        artifactId: String,
        kind: ArtifactCardKind,
        title: String,
        language: String,
        lineCount: Int,
        byteLength: Int,
        source: String? = nil,
        referenceUrl: String? = nil,
        workspacePath: String? = nil,
        mcpServer: String? = nil,
        mcpTool: String? = nil,
        resourceUri: String? = nil,
        isStreaming: Bool = false
    ) {
        self.artifactId = artifactId
        self.kind = kind
        self.title = title
        self.language = language
        self.lineCount = max(0, lineCount)
        self.byteLength = max(0, byteLength)
        self.source = source
        self.referenceUrl = referenceUrl
        self.workspacePath = workspacePath
        self.mcpServer = mcpServer
        self.mcpTool = mcpTool
        self.resourceUri = resourceUri
        self.isStreaming = isStreaming
    }

    /// Primary copyable text for one-tap card Copy actions.
    public var copyablePayload: String? {
        if let source, !source.isEmpty { return source }
        if let referenceUrl, !referenceUrl.isEmpty { return referenceUrl }
        if let workspacePath, !workspacePath.isEmpty { return workspacePath }
        if let resourceUri, !resourceUri.isEmpty { return resourceUri }
        return nil
    }

    /// Converts a host-projected `CanonicalDisplayArtifactCard` wire payload into a native card.
    public init(from wire: CanonicalDisplayArtifactCard) {
        self.init(
            artifactId: wire.artifactId,
            kind: wire.kind,
            title: wire.title,
            language: wire.language ?? wire.kind.rawValue,
            lineCount: wire.lineCount,
            byteLength: wire.byteLength,
            source: wire.inlineSource,
            referenceUrl: wire.url,
            workspacePath: wire.sourcePath,
            mcpServer: wire.mcpServer,
            mcpTool: wire.mcpTool,
            resourceUri: wire.resourceUri,
            isStreaming: wire.isStreaming ?? false
        )
    }
}
