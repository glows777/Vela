#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Full-bleed remote desktop stage combining hardware-accelerated `ScreenMetalVideoView`,
/// binary JPEG fallback rendering, Trackpad/Direct Touch gesture handling, pinch zoom/pan,
/// and the monochrome trackpad cursor overlay.
struct ScreenTouchStageView: View {
    @Bindable var model: ScreenLiveModel
    var isKeyboardVisible: Bool = false
    @Environment(\.displayScale) private var displayScale
    @Environment(\.locale) private var locale

    var body: some View {
        GeometryReader { geo in
            let stageSize = geo.size
            let contentSize = model.contentAspectSize
            let fitRect = ScreenViewportTransform.aspectFitRect(content: contentSize, in: stageSize)

            ZStack {
                Color.black

                ZStack {
                    if let fallback = model.fallbackImage, !model.showsLiveVideo {
                        Image(uiImage: fallback)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(width: fitRect.width, height: fitRect.height)
                            .accessibilityIdentifier("remoteScreenFallbackFrame")
                    }

                    if let track = model.videoTrack {
                        ScreenMetalVideoView(
                            track: track,
                            wantsFrameNotification: !model.showsLiveVideo && !model.isLocked
                        ) { size in
                            model.noteVideoFrameRendered(size: size)
                        }
                        .frame(width: fitRect.width, height: fitRect.height)
                        .opacity(model.showsLiveVideo ? 1 : 0)
                        .accessibilityIdentifier("remoteScreenMetalVideo")
                    }
                }
                .scaleEffect(model.viewport.scale)
                .offset(model.viewport.offset)

                if !model.hasPicture {
                    placeholderView
                }

                ScreenGestureCaptureView(
                    stageSize: stageSize,
                    contentSize: contentSize,
                    touchMode: model.touchMode,
                    viewport: model.viewport,
                    onViewportChange: { next in
                        model.viewport = next
                    },
                    onTrackpadMove: { delta in
                        model.moveTrackpadCursor(delta: delta, stageSize: stageSize)
                    },
                    onPointer: { action, normPoint, fresh in
                        model.sendPointer(action: action, normalizedPoint: normPoint, fresh: fresh)
                    },
                    onScroll: { dx, dy, normPoint in
                        model.sendScroll(dx: dx, dy: dy, normalizedPoint: normPoint)
                    }
                )
                .accessibilityIdentifier("remoteScreenTouchStage")

                if model.touchMode == .trackpad && model.hasPicture {
                    let cursorPos = model.viewport.stagePoint(
                        fromNormalized: model.cursorNormalized,
                        content: contentSize,
                        in: stageSize
                    )
                    ScreenMonoCursor()
                        .position(x: cursorPos.x + 6, y: cursorPos.y + 10)
                        .accessibilityIdentifier("remoteScreenCursor")
                }
            }
            .frame(width: stageSize.width, height: stageSize.height)
            .clipped()
            .onAppear {
                model.updateStageGeometry(size: stageSize, scale: Double(displayScale), keyboardVisible: isKeyboardVisible)
            }
            .onChange(of: stageSize) { _, newSize in
                model.updateStageGeometry(size: newSize, scale: Double(displayScale), keyboardVisible: isKeyboardVisible)
            }
            .onChange(of: isKeyboardVisible) { _, visible in
                model.updateStageGeometry(size: stageSize, scale: Double(displayScale), keyboardVisible: visible)
            }
        }
    }

    private var placeholderView: some View {
        VStack(spacing: 12) {
            if model.transportStatus == .connecting || isReconnecting {
                ProgressView()
                    .tint(ScreenGlassTokens.colors.ink)
            } else {
                Image(systemName: "display")
                    .font(.system(size: 32, weight: .light))
                    .foregroundStyle(ScreenGlassTokens.colors.inkSecondary)
            }
            Text(statusHeadline)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ScreenGlassTokens.colors.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            if let error = model.lastError, !error.isEmpty {
                Text(verbatim: error)
                    .font(.caption)
                    .foregroundStyle(ScreenGlassTokens.colors.blocked)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                Button {
                    model.reconnect()
                } label: {
                    Text(VelaL10n.r("Reconnect", locale: locale))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ScreenGlassTokens.colors.ink)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.plain)
                .screenGlassCapsule(interactive: true)
                .accessibilityIdentifier("remoteScreenReconnectButton")
            }
        }
    }

    private var isReconnecting: Bool {
        if case .reconnecting = model.transportStatus { return true }
        return false
    }

    private var statusHeadline: LocalizedStringResource {
        switch model.transportStatus {
        case .connected:
            return VelaL10n.r("Waiting for first frame…", locale: locale)
        case .connecting:
            return VelaL10n.r("Connecting to remote screen…", locale: locale)
        case .reconnecting(let attempt, _, _):
            return VelaL10n.r("Reconnecting (#\(attempt))…", locale: locale)
        case .failed:
            return VelaL10n.r("Remote screen connection failed", locale: locale)
        case .disconnected:
            return VelaL10n.r("Remote screen disconnected", locale: locale)
        }
    }
}

// MARK: - UIKit Multi-Touch Gesture Overlay

/// Dedicated UIKit gesture view supporting Trackpad and Direct Touch interactions:
/// - Trackpad: 1-finger pan moves cursor relatively, 1-finger tap left-clicks, 2-finger tap right-clicks,
///   2-finger pan scrolls continuously, long-press + slide drags (`down(fresh: true)` -> `move` -> `up`),
///   pinch zooms & pans viewport.
/// - Direct: 1-finger tap left-clicks at mapped point, double-tap double-clicks, long-press right-clicks,
///   1-finger pan scrolls (or pans when zoomed), pinch zooms & pans viewport.
private struct ScreenGestureCaptureView: UIViewRepresentable {
    let stageSize: CGSize
    let contentSize: CGSize
    let touchMode: ScreenTouchMode
    let viewport: ScreenViewportTransform
    let onViewportChange: @MainActor (ScreenViewportTransform) -> Void
    let onTrackpadMove: @MainActor (CGSize) -> Void
    let onPointer: @MainActor (ScreenPointerAction, CGPoint?, Bool?) -> Void
    let onScroll: @MainActor (Double, Double, CGPoint?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.backgroundColor = .clear
        view.isMultipleTouchEnabled = true
        context.coordinator.attach(to: view)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.parent = self
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: ScreenGestureCaptureView
        private var lastPanPoint: CGPoint = .zero
        private var lastScrollPoint: CGPoint = .zero
        private var lastDragPoint: CGPoint = .zero
        private var isDraggingTrackpad = false
        private var isPinching = false
        private var pinchEndedAt: ContinuousClock.Instant?
        private var pinchStartViewport = ScreenViewportTransform.identity
        private var pinchStartCenter: CGPoint = .zero
        private weak var oneFingerPanRecognizer: UIPanGestureRecognizer?
        private weak var twoFingerPanRecognizer: UIPanGestureRecognizer?
        private weak var pinchRecognizer: UIPinchGestureRecognizer?

        private var isPinchSuppressingPan: Bool {
            if isPinching { return true }
            if let state = pinchRecognizer?.state, state == .began || state == .changed {
                return true
            }
            if let ended = pinchEndedAt, ended.duration(to: ContinuousClock.now) < .milliseconds(180) {
                return true
            }
            return false
        }

        init(parent: ScreenGestureCaptureView) {
            self.parent = parent
        }

        func attach(to view: UIView) {
            let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap(_:)))
            singleTap.numberOfTapsRequired = 1
            singleTap.numberOfTouchesRequired = 1

            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
            doubleTap.numberOfTapsRequired = 2
            doubleTap.numberOfTouchesRequired = 1
            singleTap.require(toFail: doubleTap)

            let twoFingerTap = UITapGestureRecognizer(target: self, action: #selector(handleTwoFingerTap(_:)))
            twoFingerTap.numberOfTapsRequired = 1
            twoFingerTap.numberOfTouchesRequired = 2

            let oneFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleOneFingerPan(_:)))
            oneFingerPan.minimumNumberOfTouches = 1
            oneFingerPan.maximumNumberOfTouches = 1
            oneFingerPan.delegate = self

            let twoFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleTwoFingerPan(_:)))
            twoFingerPan.minimumNumberOfTouches = 2
            twoFingerPan.maximumNumberOfTouches = 2
            twoFingerPan.delegate = self

            let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
            pinch.delegate = self

            let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
            longPress.minimumPressDuration = 0.35
            longPress.allowableMovement = 18

            self.oneFingerPanRecognizer = oneFingerPan
            self.twoFingerPanRecognizer = twoFingerPan
            self.pinchRecognizer = pinch

            for gesture in [singleTap, doubleTap, twoFingerTap, oneFingerPan, twoFingerPan, pinch, longPress] {
                view.addGestureRecognizer(gesture)
            }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            // Never run pinch zoom simultaneously with one- or two-finger pan; `handlePinch` already
            // translates the viewport by `center - pinchStartCenter` so remote scroll/cursor stays clean.
            false
        }

        private func mapPoint(_ point: CGPoint) -> CGPoint? {
            parent.viewport.normalizedPoint(
                fromStagePoint: point,
                content: parent.contentSize,
                in: parent.stageSize
            )
        }

        @objc private func handleSingleTap(_ g: UITapGestureRecognizer) {
            guard g.state == .ended else { return }
            if parent.touchMode == .trackpad {
                parent.onPointer(.click, nil, nil)
            } else if let norm = mapPoint(g.location(in: g.view)) {
                parent.onPointer(.click, norm, nil)
            }
        }

        @objc private func handleDoubleTap(_ g: UITapGestureRecognizer) {
            guard g.state == .ended else { return }
            if parent.touchMode == .trackpad {
                parent.onPointer(.double, nil, nil)
            } else if let norm = mapPoint(g.location(in: g.view)) {
                parent.onPointer(.double, norm, nil)
            }
        }

        @objc private func handleTwoFingerTap(_ g: UITapGestureRecognizer) {
            guard g.state == .ended else { return }
            if parent.touchMode == .trackpad {
                parent.onPointer(.right, nil, nil)
            } else if let norm = mapPoint(g.location(in: g.view)) {
                parent.onPointer(.right, norm, nil)
            }
        }

        @objc private func handleOneFingerPan(_ g: UIPanGestureRecognizer) {
            guard !isPinchSuppressingPan else { return }
            let loc = g.location(in: g.view)
            switch g.state {
            case .began:
                lastPanPoint = loc
            case .changed:
                let dx = loc.x - lastPanPoint.x
                let dy = loc.y - lastPanPoint.y
                lastPanPoint = loc
                if parent.touchMode == .trackpad {
                    parent.onTrackpadMove(CGSize(width: dx, height: dy))
                } else if parent.viewport.isZoomed {
                    let shifted = ScreenViewportTransform(
                        scale: parent.viewport.scale,
                        offset: CGSize(
                            width: parent.viewport.offset.width + dx,
                            height: parent.viewport.offset.height + dy
                        )
                    )
                    parent.onViewportChange(shifted.clamped(content: parent.contentSize, in: parent.stageSize))
                } else {
                    parent.onScroll(Double(dx) * 0.45, Double(dy) * 0.45, mapPoint(loc))
                }
            default:
                break
            }
        }

        @objc private func handleTwoFingerPan(_ g: UIPanGestureRecognizer) {
            guard !isPinchSuppressingPan else { return }
            let loc = g.location(in: g.view)
            switch g.state {
            case .began:
                lastScrollPoint = loc
            case .changed:
                let dx = loc.x - lastScrollPoint.x
                let dy = loc.y - lastScrollPoint.y
                lastScrollPoint = loc
                if parent.viewport.isZoomed && parent.touchMode == .trackpad {
                    // When zoomed in trackpad mode, two-finger scroll still scrolls the remote page cleanly.
                    parent.onScroll(Double(dx) * 0.6, Double(dy) * 0.6, nil)
                } else {
                    let norm = parent.touchMode == .direct ? mapPoint(loc) : nil
                    parent.onScroll(Double(dx) * 0.6, Double(dy) * 0.6, norm)
                }
            default:
                break
            }
        }

        @objc private func handlePinch(_ g: UIPinchGestureRecognizer) {
            let center = g.location(in: g.view)
            switch g.state {
            case .began:
                isPinching = true
                pinchEndedAt = nil
                cancelActivePanRecognizers()
                pinchStartViewport = parent.viewport
                pinchStartCenter = center
            case .changed:
                let nextScale = pinchStartViewport.scale * g.scale
                let panDeltaX = center.x - pinchStartCenter.x
                let panDeltaY = center.y - pinchStartCenter.y
                let next = ScreenViewportTransform(
                    scale: nextScale,
                    offset: CGSize(
                        width: pinchStartViewport.offset.width + panDeltaX,
                        height: pinchStartViewport.offset.height + panDeltaY
                    )
                )
                parent.onViewportChange(next.clamped(content: parent.contentSize, in: parent.stageSize))
            case .ended, .cancelled, .failed:
                isPinching = false
                pinchEndedAt = ContinuousClock.now
            default:
                break
            }
        }

        private func cancelActivePanRecognizers() {
            for recognizer in [oneFingerPanRecognizer, twoFingerPanRecognizer] {
                guard let recognizer, recognizer.state == .began || recognizer.state == .changed else { continue }
                recognizer.isEnabled = false
                recognizer.isEnabled = true
            }
        }

        @objc private func handleLongPress(_ g: UILongPressGestureRecognizer) {
            let loc = g.location(in: g.view)
            if parent.touchMode == .direct {
                if g.state == .began, let norm = mapPoint(loc) {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    parent.onPointer(.right, norm, nil)
                }
                return
            }

            // Trackpad long-press + slide: send `down(fresh: true)` so macOS never mistakes drag for double-click word selection.
            switch g.state {
            case .began:
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                lastDragPoint = loc
                isDraggingTrackpad = true
                parent.onPointer(.down, nil, true)
            case .changed where isDraggingTrackpad:
                let dx = loc.x - lastDragPoint.x
                let dy = loc.y - lastDragPoint.y
                lastDragPoint = loc
                parent.onTrackpadMove(CGSize(width: dx, height: dy))
            case .ended, .cancelled, .failed where isDraggingTrackpad:
                isDraggingTrackpad = false
                parent.onPointer(.up, nil, nil)
            default:
                break
            }
        }
    }
}
#endif
