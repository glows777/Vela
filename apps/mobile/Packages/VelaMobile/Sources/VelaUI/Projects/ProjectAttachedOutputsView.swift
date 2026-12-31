#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Bounded `@MainActor` thumbnail cache for Project raster image attachments so scrolling
/// stays smooth with zero blank flashes.
@MainActor
private enum ProjectAttachmentThumbnailCache {
    private static var imagesByKey: [String: UIImage] = [:]
    private static var order: [String] = []
    private static let maxEntries = 32

    static func image(forKey key: String) -> UIImage? {
        imagesByKey[key]
    }

    static func store(_ image: UIImage, forKey key: String) {
        if let idx = order.firstIndex(of: key) {
            order.remove(at: idx)
        }
        order.append(key)
        imagesByKey[key] = image
        while order.count > maxEntries {
            let oldest = order.removeFirst()
            imagesByKey.removeValue(forKey: oldest)
        }
    }
}

private func decodeImageDataURL(_ dataUrl: String) -> UIImage? {
    guard dataUrl.hasPrefix("data:image/"),
          let commaIdx = dataUrl.firstIndex(of: ",")
    else { return nil }
    let base64 = String(dataUrl[dataUrl.index(after: commaIdx)...])
    guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
        return nil
    }
    return UIImage(data: data)
}

/// Direction 3A `attachedOutputs` renderer for iOS 26 Projects v3 Message Stream:
/// - Uploaded Herdr raster images render as clickable `176pt`-max thumbnails opening a native
///   pinch-and-double-tap full-screen Lightbox (`fullScreenCover`), falling back cleanly to a
///   compact file chip when unavailable.
/// - `url`, non-image `file`, and `artifact` outputs render as compact `30pt` single-row
///   horizontal chips with `.contextMenu` details.
public struct ProjectAttachedOutputsView: View {
    public let messageId: String
    public let outputs: [ProjectAttachedOutput]
    public let terminalAddress: String?
    public let session: BridgeSessionModel
    public var alignment: HorizontalAlignment = .leading
    public var linkedFolders: [ProjectLinkedFolderScope] = []
    public var libraryRootPath: String? = nil
    public var isAgentMessage: Bool = true
    public let onOpenLibraryNode: (ProjectLibraryNode) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL

    @State private var copiedOutputKey: String?
    @State private var failedImageKeys: Set<String> = []
    @State private var lightboxItem: LightboxPayload?

    public init(
        messageId: String,
        outputs: [ProjectAttachedOutput],
        terminalAddress: String?,
        session: BridgeSessionModel,
        alignment: HorizontalAlignment = .leading,
        linkedFolders: [ProjectLinkedFolderScope] = [],
        libraryRootPath: String? = nil,
        isAgentMessage: Bool = true,
        onOpenLibraryNode: @escaping (ProjectLibraryNode) -> Void
    ) {
        self.messageId = messageId
        self.outputs = outputs
        self.terminalAddress = terminalAddress
        self.session = session
        self.alignment = alignment
        self.linkedFolders = linkedFolders
        self.libraryRootPath = libraryRootPath
        self.isAgentMessage = isAgentMessage
        self.onOpenLibraryNode = onOpenLibraryNode
    }

    private struct IndexedOutput: Identifiable {
        let index: Int
        let output: ProjectAttachedOutput
        var id: String { "\(index):\(output.kind.rawValue):\(output.pathOrUrl)" }
    }

    private struct LightboxPayload: Identifiable {
        let id = UUID()
        let title: String
        let path: String
        let terminalAddress: String
        let initialImage: UIImage
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let indexed = outputs.enumerated().map { IndexedOutput(index: $0.offset, output: $0.element) }
        let imageItems = indexed.filter { item in
            terminalAddress != nil
                && ProjectsMessagesHelpers.isPreviewableRasterImageOutput(item.output)
                && !failedImageKeys.contains(item.id)
        }
        let chipItems = indexed.filter { item in
            !imageItems.contains(where: { $0.id == item.id })
        }

        VStack(alignment: alignment, spacing: 6) {
            if !imageItems.isEmpty, let addr = terminalAddress {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(imageItems) { item in
                            ProjectAttachmentImageThumbnail(
                                title: item.output.label.isEmpty ? "image.png" : item.output.label,
                                path: item.output.pathOrUrl,
                                terminalAddress: addr,
                                session: session,
                                colors: colors,
                                onTap: { img in
                                    lightboxItem = LightboxPayload(
                                        title: item.output.label.isEmpty ? "image.png" : item.output.label,
                                        path: item.output.pathOrUrl,
                                        terminalAddress: addr,
                                        initialImage: img
                                    )
                                },
                                onUnavailable: {
                                    failedImageKeys.insert(item.id)
                                }
                            )
                            .accessibilityIdentifier("projectImageAttachment_\(messageId)_\(item.index)")
                        }
                    }
                    .frame(
                        maxWidth: .infinity,
                        alignment: alignment == .trailing ? .trailing : .leading
                    )
                }
            }

            if !chipItems.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(chipItems) { item in
                            outputChip(item.output, key: "\(messageId)_\(item.index)", colors: colors)
                        }
                    }
                    .frame(
                        maxWidth: .infinity,
                        alignment: alignment == .trailing ? .trailing : .leading
                    )
                }
            }
        }
        .onChange(of: terminalAddress) { _, _ in
            failedImageKeys.removeAll()
        }
        .onChange(of: session.connectionStatus.isConnected) { _, isConnected in
            if isConnected {
                failedImageKeys.removeAll()
            }
        }
        .fullScreenCover(item: $lightboxItem) { payload in
            ProjectImageLightboxView(
                title: payload.title,
                path: payload.path,
                terminalAddress: payload.terminalAddress,
                initialImage: payload.initialImage,
                session: session
            )
        }
    }

    private func outputChip(
        _ output: ProjectAttachedOutput,
        key: String,
        colors: VelaMonoColors
    ) -> some View {
        let previewNode = ProjectsMessagesHelpers.libraryPreviewNode(
            for: output,
            linkedFolders: linkedFolders,
            libraryRootPath: libraryRootPath,
            isAgentMessage: isAgentMessage
        )
        let externalURL = ProjectsMessagesHelpers.safeExternalURL(for: output)
        let hostHint = output.kind == .url
            ? ProjectsMessagesHelpers.compactOutputHostLabel(for: output)
            : nil
        let isCopied = copiedOutputKey == key

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let previewNode {
                onOpenLibraryNode(previewNode)
            } else if let externalURL {
                openURL(externalURL)
            } else {
                copyTarget(output.pathOrUrl, key: key)
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: iconName(for: output.kind, canPreview: previewNode != nil))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(previewNode != nil ? colors.ink : colors.inkSecondary)

                Text(verbatim: output.label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)

                if let hostHint, !hostHint.isEmpty {
                    Text(verbatim: hostHint)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                }

                if isCopied {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.live)
                } else {
                    Image(systemName: trailingIcon(for: output.kind, canPreview: previewNode != nil, canOpenURL: externalURL != nil))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(colors.hairlineStrong, lineWidth: 0.75)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            if let desc = output.description, !desc.isEmpty {
                Text(verbatim: desc)
            }
            Text(verbatim: output.pathOrUrl)
            if let previewNode {
                Button {
                    onOpenLibraryNode(previewNode)
                } label: {
                    Label(VelaL10n.r("Open attachment", locale: locale), systemImage: "sparkles")
                }
            }
            Button {
                copyTarget(output.pathOrUrl, key: key)
            } label: {
                Label(VelaL10n.r("Copy path", locale: locale), systemImage: "doc.on.doc")
            }
            if let externalURL {
                Button {
                    openURL(externalURL)
                } label: {
                    Label(VelaL10n.r("Open link", locale: locale), systemImage: "arrow.up.right")
                }
            }
        }
        .accessibilityLabel(accessibilityLabel(for: output, canPreview: previewNode != nil, canOpenURL: externalURL != nil))
        .accessibilityIdentifier("projectAttachedOutput_\(key)")
    }

    private func copyTarget(_ value: String, key: String) {
        UIPasteboard.general.string = value
        copiedOutputKey = key
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            if copiedOutputKey == key { copiedOutputKey = nil }
        }
    }

    private func iconName(for kind: ProjectAttachedOutputKind, canPreview: Bool) -> String {
        switch kind {
        case .artifact: "sparkles"
        case .file: canPreview ? "sparkles" : "doc.text"
        case .url: "globe"
        }
    }

    private func trailingIcon(
        for kind: ProjectAttachedOutputKind,
        canPreview: Bool,
        canOpenURL: Bool
    ) -> String {
        if canPreview { return "chevron.right" }
        if kind == .url && canOpenURL { return "arrow.up.right" }
        return "doc.on.doc"
    }

    private func accessibilityLabel(
        for output: ProjectAttachedOutput,
        canPreview: Bool,
        canOpenURL: Bool
    ) -> LocalizedStringResource {
        if canPreview { return VelaL10n.r("Open attachment", locale: locale) }
        if output.kind == .url && canOpenURL { return VelaL10n.r("Open link", locale: locale) }
        return VelaL10n.r("Copy path", locale: locale)
    }
}

private struct ProjectAttachmentImageThumbnail: View {
    let title: String
    let path: String
    let terminalAddress: String
    let session: BridgeSessionModel
    let colors: VelaMonoColors
    let onTap: (UIImage) -> Void
    let onUnavailable: () -> Void

    @State private var image: UIImage?
    @State private var isLoading = false

    private var cacheKey: String { "\(terminalAddress)\0\(path)" }

    var body: some View {
        Group {
            if let image {
                let ratio = max(0.55, min(2.2, image.size.width / max(1, image.size.height)))
                let width = min(176, max(96, 124 * ratio))
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onTap(image)
                } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: width, height: width / ratio)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.hairlineStrong, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: title))
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.surfaceSubtle)
                    .frame(width: 156, height: 104)
                    .overlay {
                        ProgressView().controlSize(.small)
                    }
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
            }
        }
        .task(id: cacheKey) {
            if let cached = ProjectAttachmentThumbnailCache.image(forKey: cacheKey) {
                image = cached
                return
            }
            guard !isLoading else { return }
            isLoading = true
            defer { isLoading = false }
            do {
                if let dataUrl = try await session.readAttachmentImage(
                    terminal: terminalAddress,
                    path: path,
                    thumbnail: true
                ), let decoded = decodeImageDataURL(dataUrl) {
                    ProjectAttachmentThumbnailCache.store(decoded, forKey: cacheKey)
                    image = decoded
                } else if !Task.isCancelled {
                    onUnavailable()
                }
            } catch {
                if Task.isCancelled || error is CancellationError { return }
                onUnavailable()
            }
        }
    }
}

private struct ProjectImageLightboxView: View {
    let title: String
    let path: String
    let terminalAddress: String
    let initialImage: UIImage
    let session: BridgeSessionModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale

    @State private var fullImage: UIImage?
    @State private var scale: CGFloat = 1
    @State private var baseScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var baseOffset: CGSize = .zero

    private var displayedImage: UIImage { fullImage ?? initialImage }

    private func clampedOffset(_ candidate: CGSize, for currentScale: CGFloat, in size: CGSize) -> CGSize {
        guard currentScale > 1.02 else { return .zero }
        let maxX = max(0, (currentScale - 1) * size.width / 2)
        let maxY = max(0, (currentScale - 1) * size.height / 2)
        return CGSize(
            width: min(maxX, max(-maxX, candidate.width)),
            height: min(maxY, max(-maxY, candidate.height))
        )
    }

    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                Image(uiImage: displayedImage)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .offset(offset)
                    .frame(width: geo.size.width, height: geo.size.height)
                    .contentShape(Rectangle())
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                scale = max(1, min(4, baseScale * value.magnification))
                                offset = clampedOffset(offset, for: scale, in: geo.size)
                            }
                            .onEnded { _ in
                                baseScale = scale
                                if scale <= 1.02 {
                                    withAnimation(.easeOut(duration: 0.16)) {
                                        scale = 1
                                        baseScale = 1
                                        offset = .zero
                                        baseOffset = .zero
                                    }
                                } else {
                                    let clamped = clampedOffset(offset, for: scale, in: geo.size)
                                    offset = clamped
                                    baseOffset = clamped
                                }
                            }
                    )
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { value in
                                guard scale > 1.02 else { return }
                                offset = clampedOffset(
                                    CGSize(
                                        width: baseOffset.width + value.translation.width,
                                        height: baseOffset.height + value.translation.height
                                    ),
                                    for: scale,
                                    in: geo.size
                                )
                            }
                            .onEnded { _ in
                                baseOffset = clampedOffset(offset, for: scale, in: geo.size)
                            }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.easeOut(duration: 0.18)) {
                            if scale > 1.05 {
                                scale = 1
                                baseScale = 1
                                offset = .zero
                                baseOffset = .zero
                            } else {
                                scale = 2.2
                                baseScale = 2.2
                            }
                        }
                    }
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(VelaL10n.r("Done", locale: locale)) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .task {
            if let dataUrl = try? await session.readAttachmentImage(
                terminal: terminalAddress,
                path: path,
                thumbnail: false
            ), let decoded = decodeImageDataURL(dataUrl) {
                fullImage = decoded
            }
        }
        .accessibilityIdentifier("projectImageLightbox")
    }
}
#endif
