import AVFAudio
import MetalKit
import SwiftUI

/// SwiftUI observes only page transitions. Idle movement stays on the Metal clock.
@MainActor
@Observable final class PressDirector: NSObject, MTKViewDelegate {
    @ObservationIgnored private var motion: PressMotion
    @ObservationIgnored private var renderer: PressRenderer?
    @ObservationIgnored private weak var view: MTKView?
    @ObservationIgnored private var surface: PressViewport?
    @ObservationIgnored private var displayed: PressPose?
    @ObservationIgnored private var lastFrame: TimeInterval?
    @ObservationIgnored private var lastTouch: Float = 0
    @ObservationIgnored private var active = false
    @ObservationIgnored private var players: [PressMotion.Cue: AVAudioPlayer] = [:]

    private(set) var page: Float
    var currentPage: PressPage { PressMotion.nearest(page) }
    private(set) var tear: Float
    private(set) var phase: PressMotion.Phase
    private(set) var paused = false
    private(set) var sound: Bool
    private(set) var error: String?
    var soundFailure: String?

    init(completed: Bool) {
        let initial = PressMotion(completed: completed)
        motion = initial
        page = initial.page
        phase = initial.phase
        tear = initial.tear
        sound = UserDefaults.standard.bool(forKey: "greetingSound")
        super.init()
    }

    func attach(_ view: MTKView) {
        do {
            guard let device = view.device else {
                throw PressError(String(localized: "Vela’s paper press requires Metal."))
            }
            renderer = try PressRenderer(device: device, samples: view.sampleCount)
            self.view = view
            view.delegate = self
        } catch {
            fail(error)
        }
    }

    func detach() {
        view?.delegate = nil
        view?.isPaused = true
        view = nil
        renderer = nil
        stopAudio()
    }

    func resize(_ viewport: PressViewport, density: CGFloat) {
        guard let view, viewport.width > 0, viewport.height > 0 else { return }
        let resolution = min(Float(density), 1300 / viewport.width)
        let size = CGSize(
            width: CGFloat(round(viewport.width * resolution)), height: CGFloat(round(viewport.height * resolution))
        )
        let changed = surface != viewport || view.drawableSize != size
        surface = viewport
        if view.drawableSize != size { view.drawableSize = size }
        if changed { refresh() }
    }

    func setActive(_ enabled: Bool) {
        if !enabled {
            motion.release(cancelled: true)
            stopAudio()
        }
        active = enabled
        lastFrame = nil
        refresh()
    }

    private func refresh() {
        guard let view, error == nil else { return }
        let stationary = motion.paused || motion.phase == .draft
        view.enableSetNeedsDisplay = stationary
        view.isPaused = stationary || !active
        if stationary && active { view.setNeedsDisplay() }
    }

    func setPaused(_ value: Bool) {
        motion.pause(value)
        paused = value
        lastFrame = nil
        update()
    }

    func replay() {
        motion = PressMotion(paused: paused)
        lastFrame = nil
        displayed = nil
        update()
    }

    func skipToPairing() {
        guard motion.phase != .draft else { return }
        motion = PressMotion(completed: true, paused: paused)
        lastFrame = nil
        displayed = nil
        update()
    }

    func turn(to destination: PressPage) { update(motion.turn(to: destination)) }
    func next() { update(motion.advance()) }

    func gesture(start: CGPoint, translation: CGSize) {
        guard let surface, let pose = displayed else { return }
        let p = SIMD2(Float(start.x) / surface.width, Float(start.y) / surface.height)
        motion.begin(pose.hit(p, in: surface))
        motion.drag(SIMD2(Float(translation.width), Float(translation.height)) / surface.width)
        update()
    }

    func release(velocity: CGSize = .zero, cancelled: Bool = false) {
        guard let surface else { return }
        let v = SIMD2(Float(velocity.width), Float(velocity.height)) / surface.width
        update(motion.release(velocity: v, cancelled: cancelled))
    }

    private func update(_ cue: PressMotion.Cue? = nil) {
        lastTouch = motion.time
        if let cue {
            UIImpactFeedbackGenerator(style: cue == .tear ? .medium : .soft).impactOccurred()
            if sound { play(cue) }
        }
        syncPosition()
        refresh()
    }

    private func syncPosition() {
        if page != motion.page { page = motion.page }
        if tear != motion.tear { tear = motion.tear }
        if phase != motion.phase { phase = motion.phase }
    }

    func toggleSound() {
        sound.toggle()
        if sound { play(.click) } else { stopAudio() }
        UserDefaults.standard.set(sound, forKey: "greetingSound")
    }

    private func stopAudio() {
        for player in players.values { player.stop() }
    }

    private func play(_ cue: PressMotion.Cue) {
        do {
            guard let url = Bundle.main.url(forResource: cue.rawValue, withExtension: "wav") else {
                throw PressError(String(localized: "The bundled \(cue.rawValue) sound is missing."))
            }
            if players.isEmpty { try AVAudioSession.sharedInstance().setCategory(.ambient) }
            let player = try players[cue] ?? AVAudioPlayer(contentsOf: url)
            players[cue] = player
            player.currentTime = 0
            guard player.play() else {
                throw PressError(String(localized: "Unable to play \(cue.rawValue). Check your audio output."))
            }
        } catch {
            sound = false
            UserDefaults.standard.set(false, forKey: "greetingSound")
            soundFailure = error.localizedDescription
        }
    }

    private func fail(_ reason: Error) {
        view?.isPaused = true
        renderer = nil
        let message = reason.localizedDescription
        Task { @MainActor in
            self.error = message
            self.setPaused(true)
        }
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
        guard active, error == nil, let renderer, let surface, let pass = view.currentRenderPassDescriptor,
            let drawable = view.currentDrawable
        else { return }
        let now = CACurrentMediaTime()
        let dt = Float(min(0.065, max(0, now - (lastFrame ?? now))))
        if lastFrame == nil && sound && motion.time == 0 && !motion.paused && motion.phase == .tour {
            play(.feed)
        }
        lastFrame = now
        let done = motion.phase == .draft
        motion.tick(dt)
        let resting = !motion.busy && motion.time - lastTouch > 12
        let fps = resting || ProcessInfo.processInfo.isLowPowerModeEnabled ? 30 : 60
        if view.preferredFramesPerSecond != fps { view.preferredFramesPerSecond = fps }
        let pose = PressPose(motion, in: surface)
        do {
            let commands = try renderer.encode(pose, pass: pass)
            commands.addCompletedHandler { [weak self] command in
                guard let error = command.error else { return }
                let detail = error.localizedDescription
                let failure = PressError(String(localized: "Metal could not draw the printer. \(detail)"))
                Task { @MainActor in self?.fail(failure) }
            }
            commands.present(drawable)
            commands.commit()
            displayed = pose
            syncPosition()
            if !done && motion.phase == .draft { refresh() }
        } catch {
            fail(error)
        }
    }
}

struct PressView: UIViewRepresentable {
    let director: PressDirector
    let viewport: PressViewport
    @Environment(\.displayScale) private var density

    func makeUIView(context: Context) -> MTKView {
        let device = MTLCreateSystemDefaultDevice()
        let view = MTKView(frame: .zero, device: device)
        view.isPaused = true
        view.isUserInteractionEnabled = false
        view.autoResizeDrawable = false
        view.colorPixelFormat = .bgra8Unorm
        view.depthStencilPixelFormat = .depth32Float
        view.sampleCount = device?.supportsTextureSampleCount(4) == true ? 4 : 1
        view.backgroundColor = UIColor(named: "LaunchBackground")
        director.attach(view)
        return view
    }

    func updateUIView(_ view: MTKView, context: Context) { director.resize(viewport, density: density) }

    static func dismantleUIView(_ view: MTKView, coordinator: Void) {
        (view.delegate as? PressDirector)?.detach()
    }
}
