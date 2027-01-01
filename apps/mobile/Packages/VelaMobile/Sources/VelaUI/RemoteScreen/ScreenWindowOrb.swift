#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Edge-snapping Liquid Glass Window Orb:
/// - Upper half opens the Window Picker sheet (list `windows`, focus, single-window stream, close).
/// - Lower half immediately jumps to the previous app window (`focus_previous`).
struct ScreenWindowOrb: View {
    @Bindable var model: ScreenLiveModel
    let bounds: CGRect

    @AppStorage("vela.screen.windowOrb.trailing") private var trailing = true
    @AppStorage("vela.screen.windowOrb.yFraction") private var yFraction = 0.44
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragOffset: CGSize = .zero
    @State private var isDragging = false
    @State private var isAwake = true
    @State private var wakeNonce = 0
    @State private var droppedAt = Date.distantPast

    static let orbSize = CGSize(width: 44, height: 92)
    static let edgeMargin: CGFloat = 10

    var body: some View {
        let front = ScreenWindowHelpers.frontWindow(in: model.windows)
        let previous = ScreenWindowHelpers.previousWindow(in: model.windows)

        VStack(spacing: 0) {
            Button {
                guard Date().timeIntervalSince(droppedAt) > 0.25 else { return }
                UISelectionFeedbackGenerator().selectionChanged()
                wake()
                model.isWindowPickerPresented = true
            } label: {
                orbGlyph(for: front, fallbackSymbol: "macwindow.on.rectangle")
                    .frame(width: Self.orbSize.width, height: Self.orbSize.height * 0.5)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Windows", locale: locale))
            .accessibilityIdentifier("remoteScreenWindowOrbList")

            Rectangle()
                .fill(Color.white.opacity(0.26))
                .frame(width: 22, height: 0.5)

            Button {
                guard Date().timeIntervalSince(droppedAt) > 0.25 else { return }
                UISelectionFeedbackGenerator().selectionChanged()
                wake()
                model.focusPreviousWindow()
            } label: {
                ZStack(alignment: .bottomTrailing) {
                    orbGlyph(for: previous, fallbackSymbol: "arrow.uturn.backward")
                    if previous != nil {
                        Image(systemName: "arrow.uturn.backward")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 14, height: 14)
                            .background(Circle().fill(Color.black.opacity(0.65)))
                            .offset(x: 4, y: 3)
                    }
                }
                .frame(width: Self.orbSize.width, height: Self.orbSize.height * 0.5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(previous == nil)
            .opacity(previous == nil ? 0.50 : 1)
            .accessibilityLabel(VelaL10n.r("Previous Window", locale: locale))
            .accessibilityIdentifier("remoteScreenWindowOrbPrevious")
        }
        .frame(width: Self.orbSize.width, height: Self.orbSize.height)
        .screenGlassSurface(
            Capsule(style: .continuous),
            backdropOpacity: ScreenGlassTokens.highContrastBackdropOpacity,
            hairlineOpacity: ScreenGlassTokens.orbHairlineOpacity
        )
        .shadow(color: Color.black.opacity(0.32), radius: 8, y: 3)
        .opacity(isAwake || isDragging ? 1 : ScreenGlassTokens.orbIdleOpacity)
        .scaleEffect(isDragging && !reduceMotion ? 1.05 : 1)
        .position(x: anchorCenter.x + dragOffset.width, y: anchorCenter.y + dragOffset.height)
        .simultaneousGesture(
            DragGesture(minimumDistance: 10)
                .onChanged { value in
                    isDragging = true
                    dragOffset = value.translation
                }
                .onEnded { value in
                    let endCenter = CGPoint(
                        x: anchorCenter.x + value.translation.width,
                        y: anchorCenter.y + value.translation.height
                    )
                    let top = Self.orbSize.height * 0.5 + Self.edgeMargin
                    let span = max(1, bounds.height - 2 * top)
                    withAnimation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.12)) {
                        trailing = endCenter.x > bounds.width * 0.5
                        yFraction = Double(min(max((endCenter.y - top) / span, 0), 1))
                        dragOffset = .zero
                        isDragging = false
                    }
                    droppedAt = Date()
                    wake()
                }
        )
        .frame(width: bounds.width, height: bounds.height, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenWindowOrb")
        .task(id: wakeNonce) {
            isAwake = true
            try? await Task.sleep(for: .seconds(3.5))
            guard !Task.isCancelled else { return }
            isAwake = false
        }
    }

    private var anchorCenter: CGPoint {
        let halfW = Self.orbSize.width * 0.5 + Self.edgeMargin
        let x = trailing ? max(halfW, bounds.width - halfW) : halfW
        let halfH = Self.orbSize.height * 0.5 + Self.edgeMargin
        let y = halfH + max(0, bounds.height - 2 * halfH) * CGFloat(min(max(yFraction, 0), 1))
        return CGPoint(x: x, y: y)
    }

    private func wake() {
        wakeNonce &+= 1
    }

    @ViewBuilder
    private func orbGlyph(for window: ScreenWindowSummary?, fallbackSymbol: String) -> some View {
        if let iconB64 = window?.icon,
           let data = Data(base64Encoded: iconB64),
           let image = UIImage(data: data)
        {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(width: 24, height: 24)
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        } else if let window {
            Text(verbatim: String(window.app.prefix(1)).uppercased())
                .font(.caption.weight(.bold))
                .foregroundStyle(ScreenGlassTokens.colors.ink)
                .frame(width: 24, height: 24)
                .background(Color.white.opacity(0.20), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        } else {
            Image(systemName: fallbackSymbol)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ScreenGlassTokens.colors.ink)
        }
    }
}

/// Modal sheet listing remote macOS windows with Focus, Single-Window Stream, Full Desktop, and Close actions.
struct ScreenWindowPickerSheet: View {
    @Bindable var model: ScreenLiveModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            List {
                Section {
                    Button {
                        model.selectWindow(nil)
                        dismiss()
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "display")
                                .foregroundStyle(colors.ink)
                            Text(VelaL10n.r("Full Desktop", locale: locale))
                                .foregroundStyle(colors.ink)
                            Spacer()
                            if model.activeWindow == nil {
                                Image(systemName: "checkmark")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(colors.live)
                            }
                        }
                    }
                    .accessibilityIdentifier("remoteScreenFullDesktopOption")
                }

                Section(VelaL10n.r("Open Windows", locale: locale)) {
                    if model.windows.isEmpty {
                        Text(VelaL10n.r("No windows reported by host.", locale: locale))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    } else {
                        ForEach(model.windows, id: \.id) { window in
                            windowRow(window, colors: colors)
                        }
                    }
                }
            }
            .navigationTitle(VelaL10n.r("Windows", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Close", locale: locale)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(32)
    }

    private func windowRow(_ window: ScreenWindowSummary, colors: VelaMonoColors) -> some View {
        let isStreamed = model.activeWindow?.id == window.id
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(verbatim: window.app)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if window.focused {
                        VelaStatusDot(state: .live, size: 6)
                    }
                }
                if !window.title.isEmpty {
                    Text(verbatim: window.title)
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)

            Button {
                model.focusWindow(window.id)
                dismiss()
            } label: {
                Text(VelaL10n.r("Focus", locale: locale))
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityIdentifier("remoteScreenFocusWindow_\(window.id)")

            Button {
                model.selectWindow(isStreamed ? nil : window.id)
                dismiss()
            } label: {
                Image(systemName: isStreamed ? "arrow.down.right.and.arrow.up.left" : "macwindow")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel(VelaL10n.r("Stream single window", locale: locale))
            .accessibilityIdentifier("remoteScreenStreamWindow_\(window.id)")
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button(role: .destructive) {
                model.closeWindow(window.id)
            } label: {
                Label(VelaL10n.r("Close", locale: locale), systemImage: "xmark.circle")
            }
        }
    }
}
#endif
