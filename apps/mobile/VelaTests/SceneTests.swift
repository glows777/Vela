import AVFAudio
import Metal
import XCTest
import simd

@testable import Vela

final class SceneTests: XCTestCase {
    let viewport = PressViewport(width: 402, height: 874, headerBottom: 0.265, copyTop: 1.425, editorTop: 0.856)

    func testProgressAgreesAtBothFrameRates() {
        var a = PressMotion()
        var b = PressMotion()
        for i in 0..<130 {
            if i == 45 {
                a.advance()
                b.advance()
            }
            if i == 80 {
                a.advance()
                b.advance()
            }
            if i == 109 {
                a.advance()
                b.advance()
            }
            a.tick(1 / 30)
            b.tick(1 / 60)
            b.tick(1 / 60)
            XCTAssertEqual(a.page, b.page, accuracy: 0.0001)
            XCTAssertEqual(a.tear, b.tear, accuracy: 0.0001)
            XCTAssertEqual(a.roll, b.roll, accuracy: 0.0001)
        }
        XCTAssertEqual(a.phase, .tearing)
    }

    func testPressSequenceAndTear() {
        var m = PressMotion()
        XCTAssertLessThan(m.roll, 0)
        m.tick(1.1)
        XCTAssertEqual(m.roll, 0)
        for page in [PressPage.topic, .result] {
            XCTAssertEqual(m.advance(), .feed)
            m.tick(0.2)
            XCTAssertLessThan(m.roll, Float(page.rawValue))
            m.tick(0.6)
            XCTAssertEqual(m.selected, page)
        }
        XCTAssertEqual(m.advance(), .tear)
        m.tick(0.41)
        XCTAssertEqual(m.phase, .tearing)
        XCTAssertNil(m.advance())
        XCTAssertNil(m.turn(to: .meet))
        m.tick(0.6)
        XCTAssertEqual(m.phase, .draft)
        XCTAssertEqual(m.tear, 1)
    }

    func testCancelledAndReversedPull() {
        var m = PressMotion()
        m.tick(1.2)
        m.begin(.paper)
        m.drag([0.005, -0.193])
        XCTAssertEqual(m.page, 0.452, accuracy: 0.001)
        m.drag([-0.12, -0.07])
        m.release()
        m.tick(1)
        XCTAssertEqual(m.selected, .meet)
        m.begin(.dial)
        m.drag([0, -0.312])
        m.release(cancelled: true)
        m.tick(1)
        XCTAssertEqual(m.page, 0)
        m.begin(.dial)
        m.drag([0, -0.312])
        m.release()
        m.tick(1)
        XCTAssertEqual(m.selected, .topic)
        m.begin(.paper)
        m.drag([0.75, -0.129])
        m.release()
        m.tick(1)
        XCTAssertEqual(m.page, 0)
    }

    func testAnInterruptedFeedPicksUpAtTheDisplayedPosition() {
        var m = PressMotion()
        m.tick(1)
        m.turn(to: .result)
        m.tick(0.19)
        let shown = m.page
        m.begin(.paper)
        m.tick(0.1)
        XCTAssertEqual(m.page, shown)
        m.drag([0.021, 0])
        XCTAssertEqual(m.page, shown - 0.021 / 0.753, accuracy: 0.0001)
        m.release(velocity: [1.2, 0])
        m.tick(1)
        XCTAssertEqual(m.selected, .meet)
    }

    func testPauseAndReduceMotionStillAllowEveryPage() {
        var m = PressMotion(paused: true)
        m.tick(31)
        XCTAssertEqual(m.time, 0)
        XCTAssertEqual(m.opening, 1)
        m.advance()
        XCTAssertEqual(m.selected, .topic)
        m.begin(.key)
        m.release()
        XCTAssertEqual(m.selected, .result)
        m.advance()
        XCTAssertEqual(m.phase, .draft)
        XCTAssertEqual(m.tear, 1)
        let restored = PressMotion(completed: true)
        XCTAssertEqual(m.page, restored.page)
        XCTAssertEqual(m.tear, restored.tear)
    }

    func testControlsMatchProjectedGeometry() {
        for size in [
            viewport, PressViewport(width: 375, height: 667, headerBottom: 0.19, copyTop: 1.14, editorTop: 0.68),
        ] {
            var m = PressMotion()
            m.tick(1.13)
            let pose = PressPose(m, in: size)
            XCTAssertEqual(pose.hit(size.project(pose.body.position(PressParts.key)), in: size), .key)
            XCTAssertEqual(pose.hit(size.project(pose.body.position(PressParts.dial)), in: size), .dial)
            XCTAssertEqual(pose.hit(size.project(pose.plane.position(.zero)), in: size), .plane)
            XCTAssertEqual(pose.hit([0.54, 0.254], in: size), .paper)
            m.begin(.plane)
            XCTAssertEqual(m.release(), .click)
            XCTAssertEqual(m.flight, 0)
            m.tick(1.7)
            XCTAssertEqual(m.flight, 1)
        }
    }

    func testPostcardLeavesSpaceForKeyboardAndReturns() {
        let editing = PressViewport(width: 402, height: 874, headerBottom: 0.265, copyTop: 1.425, editorTop: 0.302)
        let completed = PressMotion(completed: true)
        XCTAssertEqual(PressPose(completed, in: editing).postcard.y, 0)
        XCTAssertEqual(PressPose(completed, in: viewport).postcard.y, 1)
    }

    func testPaperEdgesMeetAtPerforation() {
        let mesh = PressMesh()
        XCTAssertEqual(MemoryLayout<PressMesh.Vertex>.stride, 48)
        XCTAssertEqual(MemoryLayout<PressPose>.stride, 256)
        XCTAssertTrue(mesh.indices.allSatisfy { Int($0) < mesh.vertices.count })
        XCTAssertTrue(mesh.indices.count.isMultiple(of: 3))
        func seam(_ part: PressMesh.Part) -> [Vector4] {
            mesh.vertices.filter { $0.normal.w == Float(part.rawValue) && $0.uv.y == 1 }.map(\.position)
        }
        XCTAssertEqual(seam(.card).count, 29)
        XCTAssertEqual(seam(.card), seam(.roll))
    }

    func testBundledAudioCanDecode() throws {
        for cue in PressMotion.Cue.allCases {
            let location = try XCTUnwrap(Bundle.main.url(forResource: cue.rawValue, withExtension: "wav"))
            let file = try AVAudioFile(forReading: location)
            let buffer = try XCTUnwrap(
                AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
            try file.read(into: buffer)
            let samples = UnsafeBufferPointer(
                start: try XCTUnwrap(buffer.floatChannelData)[0], count: Int(buffer.frameLength))
            let peak = try XCTUnwrap(samples.lazy.map(abs).max())
            XCTAssertGreaterThan(peak, 0.02)
            XCTAssertLessThan(peak, 1)
        }
    }

    func testMetalRendersThreeDifferentPrintsAndDetachedCard() throws {
        let gpu = try XCTUnwrap(MTLCreateSystemDefaultDevice())
        let renderer = try PressRenderer(device: gpu, samples: 1)
        let w = Int(viewport.width)
        let h = Int(viewport.height)
        let desc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm, width: w, height: h, mipmapped: false)
        desc.usage = .renderTarget
        desc.storageMode = .shared
        let out = try XCTUnwrap(gpu.makeTexture(descriptor: desc))
        desc.storageMode = .private
        desc.pixelFormat = .depth32Float
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = out
        pass.colorAttachments[0].loadAction = .dontCare
        pass.colorAttachments[0].storeAction = .store
        pass.depthAttachment.texture = try XCTUnwrap(gpu.makeTexture(descriptor: desc))
        pass.depthAttachment.loadAction = .clear
        pass.depthAttachment.storeAction = .dontCare
        func draw(_ motion: PressMotion) throws -> [UInt8] {
            let command = try renderer.encode(PressPose(motion, in: viewport), pass: pass)
            command.commit()
            command.waitUntilCompleted()
            if let error = command.error { throw error }
            var bytes = [UInt8](repeating: 0, count: w * h * 4)
            out.getBytes(&bytes, bytesPerRow: w * 4, from: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0)
            return bytes
        }
        var m = PressMotion(paused: true)
        var images = [[UInt8]]()
        for _ in 0..<4 {
            images.append(try draw(m))
            m.advance()
        }
        let front = (188..<289).flatMap { y in (159..<289).map { x in 4 * (w * y + x) } }
        for i in 1...2 {
            let delta = front.filter { abs(Int(images[i][$0]) - Int(images[i - 1][$0])) > 35 }
            XCTAssertGreaterThan(delta.count, front.count / 4)
        }
        let redPixels = images.map { pixels in
            stride(from: 4 * w * 395, to: 4 * w * 534, by: 4).filter {
                pixels[$0 + 2] > 145 && pixels[$0 + 1] < 110
            }.count
        }
        XCTAssertGreaterThan(redPixels[2], 5000)
        XCTAssertEqual(redPixels[3], 0)
    }
}
