import Foundation
import simd

typealias Point3 = SIMD3<Float>
typealias Vector4 = SIMD4<Float>

extension simd_float4x4 {
    /// Intrinsic Z-X-Y rotation, matching the printer's hinge and the aircraft's bank.
    static func pose(_ p: Point3 = .zero, angles: Point3 = .zero, scale: Float = 1) -> Self {
        let qz = simd_quatf(angle: angles.z, axis: [0, 0, 1])
        let qx = simd_quatf(angle: angles.x, axis: [1, 0, 0])
        let qy = simd_quatf(angle: angles.y, axis: [0, 1, 0])
        var m = Self(qz * qx * qy)
        m.columns.0 *= scale
        m.columns.1 *= scale
        m.columns.2 *= scale
        m.columns.3 = Vector4(p, 1)
        return m
    }

    func position(_ point: Point3) -> Point3 {
        let v = self * Vector4(point, 1)
        return Point3(v.x, v.y, v.z)
    }
}

/// All distances use screen widths. The camera moves vertically without
/// changing its field of view as the text and safe area grow.
struct PressViewport: Equatable {
    var width: Float
    var height: Float
    var center: Float
    var scale: Float
    var postcardY: Float
    var postcardScale: Float

    init(width: Float, height: Float, headerBottom: Float, copyTop: Float, editorTop: Float) {
        self.width = width
        self.height = height
        let room = max(0, copyTop - headerBottom)
        scale = min(1, room / 1.14)
        center = min(copyTop - 0.655 * scale, copyTop / 2 + 0.02 * scale)
        center = max(headerBottom + 0.445 * scale, center)
        let cardRoom = max(0, editorTop - headerBottom)
        postcardScale = cardRoom < 0.2 ? 0 : min(1, cardRoom / 0.53)
        postcardY = headerBottom + cardRoom * 0.46
    }

    static let lens: Float = 3.67

    func project(_ point: Point3) -> SIMD2<Float> {
        let zoom = Self.lens / (Self.lens - point.z)
        return SIMD2(0.5 + point.x * zoom, (center - point.y * zoom) * width / height)
    }
}

/// Shared by the model, the renderer and the hit tests. The card and
/// paper leader start at the same two points on the cutter.
enum PressParts {
    static let mount = simd_float4x4.pose(angles: [0.653, -0.325, -0.055])
    static let dial = Point3(0.217, 0.142, 0.126)
    static let key = Point3(-0.231, 0.160, 0.137)
    static let slot = Point3(0, 0.15, -0.018)
}

/// Binary layout mirrored by PressUniforms in Press.metal.
struct PressPose {
    let rig, body, plane: simd_float4x4
    let viewport, controls, paper, postcard: Vector4

    init(_ motion: PressMotion, in view: PressViewport, tilt: SIMD2<Float> = .zero) {
        let t = motion.time
        let k = motion.speed
        let lift = motion.tear
        let dist = smooth(0, 0.97, motion.opening)
        let scale = view.scale
        let bounce = sin(motion.opening * .pi * 1.1) * pow(1 - motion.opening, 1.08)
        let bob = 0.01 * sin(t * 1.72)
        let x = -0.0025 - 0.017 * (1 - dist)
        let y =
            scale * (-0.244 + bob - 0.019 * abs(k) - 0.012 * motion.pressure - 0.147 * (1 - dist) + 0.012 * bounce)
        let rx = -0.021 + 0.03 * sin(t * 0.86) + tilt.y * 0.064 + k * 0.032 + lift * 0.146
        let ry = -0.088 + 0.037 * sin(t * 0.61) - tilt.x * 0.081 + k * 0.056 + (1 - dist) * 0.66 + lift * 0.35
        let rz = 0.047 - 0.014 * sin(t * 1.18) + k * 0.009 - 0.053 * (1 - dist)
        let matrix = simd_float4x4.pose(
            [x, y, 0], angles: [rx, ry, rz], scale: 0.97 * scale * (1 - (1 - dist) * 0.134))
        rig = matrix
        let aspect = view.height / view.width
        let away = smooth(0.09, 0.606, lift)
        let exit: Point3 = [0.109 * away, -(aspect + 0.3) * away, 0.075 * away]
        body = matrix * .pose(exit) * PressParts.mount
        plane = matrix * Self.flight(motion)
        viewport = [aspect, view.center, scale, PressViewport.lens]
        controls = [t, motion.page, motion.roll, k]
        paper = [0.13 + 3.35 * smooth(0.02, 0.972, motion.opening), lift, motion.pressure, away]
        postcard = [view.postcardY, view.postcardScale, bob, tilt.x]
    }

    func hit(_ point: SIMD2<Float>, in view: PressViewport) -> PressMotion.Part {
        let parts: [(PressMotion.Part, Point3, Float)] = [
            (.key, body.position(PressParts.key), 0.092),
            (.dial, body.position(PressParts.dial), 0.096),
            (.plane, plane.position(.zero), 0.119),
        ]
        for (part, center, radius) in parts {
            let diff = (view.project(center) - point) * SIMD2(view.width, view.height)
            if simd_length(diff) < max(23, radius * view.width * view.scale) { return part }
        }
        return .paper
    }

    private static let path: [Point3] = [
        [-0.303, 0.473, 0.162], [-0.083, 0.636, -0.291], [0.345, 0.492, -0.148], [0.39, 0.38, -0.074],
        [0.323, 0.312, 0.216], [-0.012, 0.354, 0.53], [-0.328, 0.366, 0.36], [-0.342, 0.514, 0.269],
        [-0.294, 0.542, 0.159],
    ]

    private static func flight(_ motion: PressMotion) -> simd_float4x4 {
        let f = motion.flight
        let t = motion.time
        let q = f * Float(path.count - 1)
        let i = min(Int(q), path.count - 2)
        let a = path[max(i - 1, 0)]
        let b = path[i]
        let c = path[i + 1]
        let d = path[min(i + 2, path.count - 1)]
        let part = q - Float(i)
        let m = (c - a) * 0.5
        let n = (d - b) * 0.5
        let quadratic = (c - b) * 3 - m * 2 - n
        let cubic = (b - c) * 2 + m + n
        let curve = quadratic + cubic * part
        let loop = b + (m + curve * part) * part
        let weight = smooth(0.025, 0.16, f) * (1 - smooth(0.813, 0.995, f))
        let phase = abs(sin(.pi * motion.page))
        let jump = sin(f * Float.pi)
        let hover = Point3(
            -0.274 + 0.016 * sin(t * 1.42) - 0.019 * phase,
            0.469 + 0.029 * cos(t * 1.52) + 0.028 * phase, 0.105 + 0.059 * sin(t * 1.35) + 0.03 * phase)
        let flyOut = smooth(0, 0.573, motion.tear)
        let offset = Point3(
            -0.53 * (1 - smooth(0, 0.65, motion.opening)) + 1.047 * flyOut,
            0.075 * (1 - smooth(0, 0.51, motion.opening)) + 0.066 * flyOut + 0.102 * sin(.pi * flyOut),
            0.674 * flyOut)
        let p = hover + (loop - hover) * weight + offset
        let bank = 0.417 + 0.116 * sin(t * 1.483) + 0.049 * motion.speed
        let angles = Point3(
            0.787 + 0.12 * sin(t * 1.75) + 0.37 * sin(f * 2 * Float.pi),
            0.214 + 0.167 * cos(t * 1.51) + 0.33 * sin(f * 4 * Float.pi),
            bank - 2 * Float.pi * f + 0.19 * jump - 0.553 * flyOut)
        return .pose(p, angles: angles, scale: 0.214 * (1 + 0.052 * sin(t * 1.76) + jump * 0.111 + 0.85 * flyOut))
    }
}
