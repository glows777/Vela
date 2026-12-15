import Foundation
import simd

/// Stationary geometry is uploaded once. The vertex program poses the moving
/// parts, feeds the strip and peels the postcard without rebuilding the mesh.
struct PressMesh {
    // Material IDs and part IDs correspond to the enums in Press.metal.
    enum Surface: Int {
        case lacquer, base, seam, cream, rubber, key, silver, bronze, darkSteel, brushed, lamp, gap
        case sheet, fold0, fold1, fold2, fold3, fold4, fold5
    }
    enum Part: Int { case body, dial, key, plane, card, roll }

    struct Vertex {
        var position: Vector4
        var normal: Vector4
        var uv: SIMD2<Float>
    }
    private(set) var vertices: [Vertex] = []
    private(set) var indices: [UInt32] = []

    init() {
        vertices.reserveCapacity(30000)
        indices.reserveCapacity(160000)
        makeCase()
        makeDial()
        makePlane()
        makePaper()
    }

    private mutating func vertex(
        _ p: Point3, _ n: Point3, _ surface: Surface, _ part: Part,
        _ uv: SIMD2<Float> = .zero
    ) {
        vertices.append(
            Vertex(
                position: Vector4(p, Float(surface.rawValue)),
                normal: Vector4(n, Float(part.rawValue)), uv: uv))
    }

    /// Join adjacent rings. The two paper edges stay open.
    private mutating func stitch(start: Int, columns: Int, rows: Int, closed: Bool) {
        for row in 1..<rows {
            for i in 0..<(closed ? columns : columns - 1) {
                let offset = start + (row - 1) * columns
                let a = UInt32(offset + i)
                let b = UInt32(offset + (i + 1) % columns)
                let c = a + UInt32(columns)
                let d = b + UInt32(columns)
                indices += [a, b, c, c, b, d]
            }
        }
    }

    // The corner radius in plan and the rolled edge are independent.
    private mutating func block(
        _ material: Surface, _ center: Point3, _ size: Point3,
        corner r: Float, bevel: Float, part: Part = .body,
        rotation: Float = 0, segments: Int = 12
    ) {
        let first = vertices.count
        let count = (segments + 1) * 4
        let rounds = segments > 6 ? 5 : 2
        let bx = size.x / 2 - r
        let bz = size.z / 2 - r
        let mount = simd_float4x4.pose(center, angles: [0, 0, rotation])
        for side: Float in [-1, 1] {
            for row in 0...rounds {
                let fraction = Float(side > 0 ? row : rounds - row) / Float(rounds)
                let angle = side * fraction * Float.pi / 2
                let y = side * (size.y / 2 - bevel) + bevel * sin(angle)
                let radius = r - bevel + bevel * cos(angle)
                for k in 0..<4 {
                    let x0 = (k == 1 || k == 2) ? -bx : bx
                    let z0 = (k < 2) ? bz : -bz
                    for i in 0...segments {
                        let a = (Float(k) + Float(i) / Float(segments)) * Float.pi / 2
                        let p = Point3(x0 + radius * cos(a), y, z0 + radius * sin(a))
                        let n = Point3(cos(angle) * cos(a), sin(angle), cos(angle) * sin(a))
                        let normal = mount * Vector4(n, 0)
                        vertex(mount.position(p), Point3(normal.x, normal.y, normal.z), material, part)
                    }
                }
            }
        }
        stitch(start: first, columns: count, rows: (rounds + 1) * 2, closed: true)
        let last = vertices.count - count
        for (offset, sign) in [(first, Float(-1)), (last, Float(1))] {
            let middle = UInt32(vertices.count)
            vertex(mount.position([0, sign * size.y / 2, 0]), [0, sign, 0], material, part)
            for i in 0..<count {
                indices += [middle, UInt32(offset + i), UInt32(offset + (i + 1) % count)]
            }
        }
    }

    private mutating func makeCase() {
        block(.base, [0, -0.062, 0], [0.786, 0.1, 0.532], corner: 0.106, bevel: 0.044)
        block(.seam, [0, -0.02, 0], [0.778, 0.022, 0.526], corner: 0.108, bevel: 0.008)
        block(.lacquer, [0, 0.057, 0], [0.79, 0.155, 0.536], corner: 0.108, bevel: 0.049)
        block(.seam, [0, 0.132, 0.066], [0.732, 0.01, 0.386], corner: 0.081, bevel: 0.004)
        block(.silver, [0, 0.134, 0.066], [0.729, 0.011, 0.386], corner: 0.084, bevel: 0.0035)
        block(.cream, [0, 0.142, 0.066], [0.724, 0.02, 0.382], corner: 0.08, bevel: 0.0088)
        for s: Float in [-1, 1] {
            for i in 0..<5 {
                block(
                    .rubber, [s * 0.396, 0.011 + Float(i) * 0.018, -0.004], [0.0082, 0.005, 0.134],
                    corner: 0.0033, bevel: 0.0017, rotation: .pi / 2, segments: 4)
            }
            for t: Float in [-1, 1] {
                block(
                    .rubber, [s * 0.273, -0.123, t * 0.171], [0.093, 0.016, 0.069], corner: 0.029, bevel: 0.007,
                    segments: 6)
            }
        }
        let slot = PressParts.slot
        block(.bronze, slot + [0, -0.001, 0], [0.616, 0.008, 0.066], corner: 0.028, bevel: 0.0022)
        block(.gap, slot + [0, 0.002, 0], [0.599, 0.01, 0.055], corner: 0.023, bevel: 0.0021)
        block(.rubber, slot + [0, 0.006, -0.007], [0.569, 0.007, 0.028], corner: 0.012, bevel: 0.0024)
        for i in 0..<77 {
            let x = -0.27 + Float(i) * 0.0071
            let base = UInt32(vertices.count)
            for p in [Point3(-0.0035, 0, 0), [0, 0.004, -0.003], [0.0035, 0, 0]] {
                vertex(slot + Point3(x, 0.007, 0.015) + p, [0, 0.72, 0.694], .bronze, .body)
            }
            indices += [base, base + 1, base + 2]
        }
        let key = PressParts.key
        block(.bronze, key + [0, -0.007, 0], [0.113, 0.008, 0.083], corner: 0.039, bevel: 0.003)
        block(.rubber, key + [0, -0.004, 0], [0.105, 0.01, 0.078], corner: 0.036, bevel: 0.004)
        block(.key, key + [0, 0.008, 0], [0.093, 0.025, 0.069], corner: 0.03, bevel: 0.009, part: .key)
        block(.bronze, key + [0, 0.020, 0], [0.026, 0.003, 0.009], corner: 0.004, bevel: 0.001, part: .key)
        block(.lamp, key + [0, 0.022, 0], [0.02, 0.002, 0.0055], corner: 0.0023, bevel: 0.0008, part: .key)
    }

    private mutating func makeDial() {
        // Lathe profile and 88 machined flutes. The dial has its own origin.
        let sections: [(Float, Float, Float, Surface)] = [
            (0.082, 0.004, 0, .rubber), (0.082, 0.012, 0, .rubber), (0.081, 0.014, 0.7, .silver),
            (0.078, 0.018, 1.25, .silver), (0.073, 0.018, 1.45, .silver), (0.073, 0.020, 0, .darkSteel),
            (0.073, 0.055, 0, .darkSteel), (0.074, 0.057, 0.15, .silver), (0.073, 0.059, 0.86, .silver),
            (0.0705, 0.06, .pi / 2, .silver),
        ]
        let count = 352
        for j in 1..<sections.count {
            let start = vertices.count
            for (radius, y, angle, _) in [sections[j - 1], sections[j]] {
                for i in 0..<count {
                    let a = Float(i) * 2 * Float.pi / Float(count)
                    let ripple: Float = j == 6 ? 1 : 0
                    let r = radius + 0.0014 * cos(88 * a) * ripple
                    let n = a + 0.84 * sin(88 * a) * ripple
                    vertex(
                        [r * cos(a), y, r * sin(a)], [cos(n) * cos(angle), sin(angle), sin(n) * cos(angle)],
                        sections[j].3, .dial)
                }
            }
            stitch(start: start, columns: count, rows: 2, closed: true)
        }
        let origin = UInt32(vertices.count)
        vertex([0, 0.06, 0], [0, 1, 0], .brushed, .dial)
        for i in 0..<96 {
            let a = Float(i) * Float.pi / 48
            let p = SIMD2<Float>(cos(a), sin(a))
            vertex([0.0705 * p.x, 0.06, 0.0705 * p.y], [0, 1, 0], .brushed, .dial, [p.x, -p.y])
            indices += [origin, origin + 1 + UInt32(i), origin + 1 + UInt32((i + 1) % 96)]
        }
    }

    private mutating func makePlane() {
        let edge: [Point3] = [
            [-0.52, 0.146, 0.493], [-0.37, 0.064, 0.199], [-0.345, 0.005, 0.026], [-0.211, -0.19, 0],
            [-0.345, 0.005, -0.026], [-0.37, 0.064, -0.199], [-0.52, 0.146, -0.493],
        ]
        let nose = Point3(0.574, 0.048, 0)
        for (i, m) in [Surface.fold0, .fold1, .fold2, .fold3, .fold4, .fold5].enumerated() {
            let normal = normalize(cross(edge[i] - nose, edge[i + 1] - nose))
            for p in [nose, edge[i], edge[i + 1]] {
                indices.append(UInt32(vertices.count))
                vertex(p, normal, m, .plane)
            }
        }
    }

    private mutating func makePaper() {
        let slot = PressParts.slot
        let left = PressParts.mount.position(slot + [-0.265, 0, 0])
        let right = PressParts.mount.position(slot + [0.265, 0, 0])
        // Non-uniform guides for both edges, parameterized in printed panels.
        let guides: [(at: Float, l: Point3, r: Point3)] = [
            (0, left, right),
            (0.246, left + [0.043, 0.138, 0.021], right + [0.043, 0.124, 0.018]),
            (0.584, [-0.144, 0.461, 0.071], [0.358, 0.367, 0.134]),
            (0.859, [-0.095, 0.588, 0.059], [0.411, 0.488, 0.079]),
            (1, [-0.114, 0.643, 0.009], [0.418, 0.545, -0.002]),
            (1.125, [-0.148, 0.667, -0.058], [0.386, 0.594, -0.078]),
            (1.24, [-0.224, 0.649, -0.184], [0.182, 0.573, -0.175]),
            (1.509, [-0.294, 0.679, -0.247], [0.09, 0.543, -0.269]),
            (1.78, [-0.311, 0.741, -0.191], [0.042, 0.581, -0.335]),
            (2.07, [-0.208, 0.811, -0.095], [0.092, 0.704, -0.237]),
            (2.312, [-0.079, 0.846, -0.061], [0.171, 0.816, -0.118]),
            (2.522, [-0.014, 0.912, -0.082], [0.212, 0.921, -0.186]),
            (2.907, [-0.068, 1.091, -0.326], [0.095, 1.071, -0.301]),
            (3.16, [-0.181, 1.193, -0.38], [0.058, 1.212, -0.398]),
        ]
        func edges(_ v: Float) -> (Point3, Point3) {
            var k = 0
            while k < guides.count - 2 && v > guides[k + 1].at { k += 1 }
            let a = guides[max(0, k - 1)]
            let b = guides[k]
            let c = guides[k + 1]
            let d = guides[min(k + 2, guides.count - 1)]
            let w = c.at - b.at
            let t = (v - b.at) / w
            let m = w * t * (1 - t) * (1 - t) / (c.at - a.at)
            let n = -w * t * t * (1 - t) / (d.at - b.at)
            func edge(_ a: Point3, _ b: Point3, _ c: Point3, _ d: Point3) -> Point3 {
                let base = b + (c - b) * smooth(0, 1, t)
                return base + (c - a) * m + (d - b) * n
            }
            return (edge(a.l, b.l, c.l, d.l), edge(a.r, b.r, c.r, d.r))
        }
        for (part, rows) in [(Part.card, 70), (.roll, 144)] {
            let first = vertices.count
            for row in 0...rows {
                let t = Float(row) / Float(rows)
                let v = part == .card ? t : 1 + 2.16 * t
                let (a, b) = edges(v)
                for col in 0...28 {
                    let u = Float(col) / 28
                    var p = a + (b - a) * u
                    p.z += 0.019 * sin(.pi * u) * pow(sin(.pi * min(1, v)), 2)
                    vertex(p, [0, 0, 1], .sheet, part, [u, v])
                }
            }
            stitch(start: first, columns: 29, rows: rows + 1, closed: false)
        }
    }
}
