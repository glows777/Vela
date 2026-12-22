import ImageIO
import MetalKit

struct PressError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

final class PressRenderer {
    let queue: MTLCommandQueue
    private let background: MTLRenderPipelineState
    private let model: MTLRenderPipelineState
    private let depth: MTLDepthStencilState
    private let vertices: MTLBuffer
    private let indices: MTLBuffer
    private let count: Int
    private let artwork: [MTLTexture]

    init(device: MTLDevice, samples: Int, bundle: Bundle = .main) throws {
        guard let commands = device.makeCommandQueue() else {
            throw PressError(String(localized: "Metal could not allocate the printer command queue."))
        }
        queue = commands
        let library = try device.makeDefaultLibrary(bundle: bundle)
        let z = MTLDepthStencilDescriptor()
        z.isDepthWriteEnabled = true
        z.depthCompareFunction = .less
        guard let depthState = device.makeDepthStencilState(descriptor: z) else {
            throw PressError(String(localized: "Could not create the depth state for Vela’s paper."))
        }
        depth = depthState
        func pipeline(_ vertex: String, _ fragment: String, blending: Bool) throws -> MTLRenderPipelineState {
            let desc = MTLRenderPipelineDescriptor()
            desc.label = fragment
            desc.vertexFunction = library.makeFunction(name: vertex)
            desc.fragmentFunction = library.makeFunction(name: fragment)
            desc.depthAttachmentPixelFormat = .depth32Float
            desc.rasterSampleCount = samples
            desc.colorAttachments[0].pixelFormat = .bgra8Unorm
            if blending {
                desc.colorAttachments[0].isBlendingEnabled = true
                desc.colorAttachments[0].sourceRGBBlendFactor = .sourceAlpha
                desc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
                desc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
            }
            return try device.makeRenderPipelineState(descriptor: desc)
        }
        background = try pipeline("backdropVertex", "backdrop", blending: false)
        model = try pipeline("modelVertex", "modelColor", blending: true)

        let mesh = PressMesh()
        func upload<T>(_ values: [T]) throws -> MTLBuffer {
            try values.withUnsafeBytes { bytes in
                guard let base = bytes.baseAddress, let buffer = device.makeBuffer(bytes: base, length: bytes.count)
                else {
                    throw PressError(String(localized: "Could not upload the printer mesh to Metal."))
                }
                return buffer
            }
        }
        vertices = try upload(mesh.vertices)
        indices = try upload(mesh.indices)
        count = mesh.indices.count

        let loader = MTKTextureLoader(device: device)
        artwork = try PressPage.allCases.map { page in
            guard let url = bundle.url(forResource: page.artwork, withExtension: "webp"),
                let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
            else {
                throw PressError(String(localized: "Could not open \(page.artwork).webp. Check the bundled illustrations."))
            }
            return try loader.newTexture(
                cgImage: image,
                options: [
                    .SRGB: false, .origin: MTKTextureLoader.Origin.topLeft, .generateMipmaps: true,
                ])
        }
    }

    func encode(_ pose: PressPose, pass: MTLRenderPassDescriptor) throws -> MTLCommandBuffer {
        guard let commands = queue.makeCommandBuffer(), let e = commands.makeRenderCommandEncoder(descriptor: pass)
        else {
            throw PressError(String(localized: "Could not start a Metal frame for the paper press."))
        }
        var frame = pose
        let stride = MemoryLayout<PressPose>.stride
        e.setVertexBytes(&frame, length: stride, index: 0)
        e.setFragmentBytes(&frame, length: stride, index: 0)
        e.setRenderPipelineState(background)
        e.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        e.setDepthStencilState(depth)
        e.setFrontFacing(.counterClockwise)
        e.setRenderPipelineState(model)
        e.setVertexBuffer(vertices, offset: 0, index: 1)
        for (index, texture) in artwork.enumerated() {
            e.setFragmentTexture(texture, index: index)
        }
        e.drawIndexedPrimitives(
            type: .triangle, indexCount: count, indexType: .uint32,
            indexBuffer: indices, indexBufferOffset: 0)
        e.endEncoding()
        return commands
    }
}
