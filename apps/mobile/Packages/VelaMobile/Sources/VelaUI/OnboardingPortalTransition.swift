#if os(iOS)
import SwiftUI

/// Coordinate space name shared between `VelaApp`, `Welcome`, and `PairingView`
/// so the inverse concentric portal expands from the exact Liquid Glass Pairing card frame.
public enum VelaStageSpace {
    public static let name = "velaStage"

    public static func fallbackPairingCardFrame(in container: CGRect) -> CGRect {
        CGRect(
            x: 22,
            y: container.height * 0.55,
            width: max(40, container.width - 44),
            height: 210
        )
    }

    /// Computes the interpolated portal hole geometry for a given `progress` in `[0, 1]`.
    /// Overscans by `-28pt` with `cornerRadius = 52` so `-28 + 52 * (1 - sqrt(2)/2) ≈ -12.8pt < 0`,
    /// guaranteeing zero stray corner triangles on iPhone 15 / 17 Pro bezels at `progress == 1.0`.
    public static func portalGeometry(
        in rect: CGRect,
        originRect: CGRect,
        progress: CGFloat
    ) -> (hole: CGRect, cornerRadius: CGFloat) {
        let t = min(max(progress, 0), 1)
        let startRect =
            (originRect.width > 40 && originRect.height > 40)
            ? originRect
            : fallbackPairingCardFrame(in: rect)
        let endRect = rect.insetBy(dx: -28, dy: -28)
        let hole = CGRect(
            x: startRect.minX + (endRect.minX - startRect.minX) * t,
            y: startRect.minY + (endRect.minY - startRect.minY) * t,
            width: startRect.width + (endRect.width - startRect.width) * t,
            height: startRect.height + (endRect.height - startRect.height) * t
        )
        let cornerRadius = 24 + (52 - 24) * t
        return (hole, cornerRadius)
    }
}

/// Even-odd `Shape` whose filled region is the full viewport minus an expanding rounded-rect hole.
/// Applied with `.clipShape(ConcentricPortalCutout(...), style: FillStyle(eoFill: true))` on `Welcome`
/// so `VelaRootView`'s native iOS 26 `TabView` Liquid Glass underneath stays 100% unclipped.
public struct ConcentricPortalCutout: Shape, Sendable {
    public var progress: CGFloat
    public var originRect: CGRect

    public var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    public init(progress: CGFloat, originRect: CGRect) {
        self.progress = progress
        self.originRect = originRect
    }

    public func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRect(rect)
        guard progress > 0.0001 else { return path }
        let (hole, cornerRadius) = VelaStageSpace.portalGeometry(
            in: rect,
            originRect: originRect,
            progress: progress
        )
        path.addRoundedRect(
            in: hole,
            cornerSize: CGSize(width: cornerRadius, height: cornerRadius),
            style: .continuous
        )
        return path
    }
}

/// Crisp `1pt` specular rim tracing the expanding concentric portal aperture.
public struct ConcentricPortalRim: Shape, Sendable {
    public var progress: CGFloat
    public var originRect: CGRect

    public var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    public init(progress: CGFloat, originRect: CGRect) {
        self.progress = progress
        self.originRect = originRect
    }

    public func path(in rect: CGRect) -> Path {
        let (hole, cornerRadius) = VelaStageSpace.portalGeometry(
            in: rect,
            originRect: originRect,
            progress: progress
        )
        return Path(roundedRect: hole, cornerRadius: cornerRadius, style: .continuous)
    }
}

/// Subtle 2-cycle damped horizontal shake for pairing authentication errors (disabled under Reduce Motion).
public struct HorizontalShakeEffect: GeometryEffect {
    public var animatableData: CGFloat
    public let amplitude: CGFloat
    public let cycles: CGFloat

    public init(trigger: Int, amplitude: CGFloat = 7, cycles: CGFloat = 2) {
        self.animatableData = CGFloat(trigger)
        self.amplitude = amplitude
        self.cycles = cycles
    }

    public func effectValue(size: CGSize) -> ProjectionTransform {
        let fraction = animatableData - floor(animatableData)
        let damped = sin(fraction * .pi * 2 * cycles) * (1 - fraction) * amplitude
        return ProjectionTransform(CGAffineTransform(translationX: damped, y: 0))
    }
}
#endif
