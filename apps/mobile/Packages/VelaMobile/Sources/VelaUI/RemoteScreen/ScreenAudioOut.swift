#if os(iOS)
import AVFoundation
import os
import WebRTC

/// Playout-only `RTCAudioDevice` backed by `AVAudioEngine` (48 kHz stereo PCM).
///
/// WebRTC's stock iOS audio device switches `AVAudioSession` to `.playAndRecord`,
/// which triggers the iOS microphone permission prompt, orange mic dot, and earpiece
/// call routing. This implementation strictly refuses recording (`initializeRecording() -> false`)
/// and configures `.playback` with `.mixWithOthers`, recovering automatically after audio
/// session interruptions or route changes.
final class ScreenAudioOut: NSObject, RTCAudioDevice, @unchecked Sendable {
    static let shared = ScreenAudioOut()

    private static let logger = Logger(subsystem: "si.velab.Vela", category: "ScreenAudioOut")
    private static let sampleRate: Double = 48_000.0
    private static let channels: Int = 2
    private static let maxFrames: Int = 4_096

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "si.velab.Vela.screen-audio")
    private let admNotifyQueue = DispatchQueue(label: "si.velab.Vela.screen-audio-adm")
    private var delegate: RTCAudioDeviceDelegate?
    private var initialized = false
    private var playoutInitialized = false
    private var playing = false
    private var restartGeneration: UInt64 = 0
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?
    private var routeChangeObserver: NSObjectProtocol?
    private let scratch = UnsafeMutablePointer<Int16>.allocate(capacity: maxFrames * channels)

    private override init() {
        super.init()
    }

    deinit {
        scratch.deallocate()
    }

    // MARK: - RTCAudioDevice (Recording Strictly Refused)

    var deviceInputSampleRate: Double { Self.sampleRate }
    var inputIOBufferDuration: TimeInterval { 0.01 }
    var inputNumberOfChannels: Int { 1 }
    var inputLatency: TimeInterval { 0 }
    var isRecordingInitialized: Bool { false }
    var isRecording: Bool { false }
    func initializeRecording() -> Bool { false }
    func startRecording() -> Bool { false }
    func stopRecording() -> Bool { true }

    // MARK: - RTCAudioDevice (Playout Only)

    var deviceOutputSampleRate: Double { Self.sampleRate }
    var outputIOBufferDuration: TimeInterval { 0.01 }
    var outputNumberOfChannels: Int { Self.channels }
    var outputLatency: TimeInterval { AVAudioSession.sharedInstance().outputLatency }
    var isInitialized: Bool { lock.withLock { initialized } }
    var isPlayoutInitialized: Bool { lock.withLock { playoutInitialized } }
    var isPlaying: Bool { lock.withLock { playing } }

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        lock.withLock {
            self.delegate = delegate
            initialized = true
        }
        return true
    }

    func terminateDevice() -> Bool {
        _ = stopPlayout()
        lock.withLock {
            delegate = nil
            initialized = false
            playoutInitialized = false
        }
        return true
    }

    func initializePlayout() -> Bool {
        lock.withLock { playoutInitialized = true }
        return true
    }

    func startPlayout() -> Bool {
        lock.withLock { playing = true }
        let started = queue.sync { startEngineLocked() }
        if started {
            installSessionObserversIfNeeded()
        } else {
            lock.withLock { playing = false }
            removeObservers()
        }
        return started
    }

    func stopPlayout() -> Bool {
        let wasPlaying = lock.withLock {
            let was = playing
            playing = false
            return was
        }
        removeObservers()
        queue.sync {
            restartGeneration &+= 1
            stopEngineLocked()
            if wasPlaying {
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        return true
    }

    func resumeIfPlaying(forceRestart: Bool = false) {
        queue.async { [self] in
            guard isPlaying else { return }
            let session = AVAudioSession.sharedInstance()
            if !forceRestart, engine?.isRunning == true, session.category == .playback {
                return
            }
            restartGeneration &+= 1
            let generation = restartGeneration
            stopEngineLocked()
            // Notify WebRTC ADM synchronously outside `self.queue` and `self.lock` so ADM thread
            // calls into `stopPlayout()` can never deadlock against this recovery path.
            admNotifyQueue.async { [self] in
                if let delegate = lock.withLock({ self.delegate }) {
                    delegate.dispatchSync {
                        delegate.notifyAudioOutputInterrupted()
                    }
                }
                queue.async { [self] in
                    guard isPlaying, restartGeneration == generation else { return }
                    _ = startEngineLocked()
                }
            }
        }
    }

    // MARK: - Observers & AVAudioEngine Lifecycle

    private func installSessionObserversIfNeeded() {
        queue.sync {
            let session = AVAudioSession.sharedInstance()
            if interruptionObserver == nil {
                interruptionObserver = NotificationCenter.default.addObserver(
                    forName: AVAudioSession.interruptionNotification,
                    object: session,
                    queue: nil
                ) { [weak self] note in
                    guard let self,
                          let rawType = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                          let type = AVAudioSession.InterruptionType(rawValue: rawType)
                    else { return }
                    switch type {
                    case .began:
                        self.queue.async {
                            self.restartGeneration &+= 1
                            self.stopEngineLocked()
                        }
                    case .ended:
                        self.resumeIfPlaying(forceRestart: true)
                    @unknown default:
                        break
                    }
                }
            }
            if routeChangeObserver == nil {
                routeChangeObserver = NotificationCenter.default.addObserver(
                    forName: AVAudioSession.routeChangeNotification,
                    object: session,
                    queue: nil
                ) { [weak self] note in
                    guard let self,
                          let rawReason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                          let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason)
                    else { return }
                    switch reason {
                    case .newDeviceAvailable, .oldDeviceUnavailable, .categoryChange, .override, .wakeFromSleep:
                        self.resumeIfPlaying(forceRestart: true)
                    default:
                        break
                    }
                }
            }
        }
    }

    private func removeObservers() {
        queue.sync {
            if let obs = configObserver {
                NotificationCenter.default.removeObserver(obs)
                configObserver = nil
            }
            if let obs = interruptionObserver {
                NotificationCenter.default.removeObserver(obs)
                interruptionObserver = nil
            }
            if let obs = routeChangeObserver {
                NotificationCenter.default.removeObserver(obs)
                routeChangeObserver = nil
            }
        }
    }

    private func startEngineLocked() -> Bool {
        // Stop any existing engine first so two AVAudioEngine render callbacks can never share `scratch`.
        stopEngineLocked()
        guard let getPlayoutData = lock.withLock({ delegate?.getPlayoutData }) else {
            return false
        }
        let session = AVAudioSession.sharedInstance()
        do {
            if session.category != .playback || !session.categoryOptions.contains(.mixWithOthers) {
                try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            }
            try session.setActive(true)
        } catch {
            Self.logger.warning("Audio session setup failed: \(error.localizedDescription, privacy: .public)")
            return false
        }

        guard let format = AVAudioFormat(
            standardFormatWithSampleRate: Self.sampleRate,
            channels: AVAudioChannelCount(Self.channels)
        ) else {
            return false
        }

        let scratchPtr = scratch
        let channelCount = Self.channels
        let frameCap = Self.maxFrames

        let sourceNode = AVAudioSourceNode(format: format) { silence, timestamp, frameCount, output in
            let abl = UnsafeMutableAudioBufferListPointer(output)
            let frames = Int(min(frameCount, UInt32(frameCap)))
            var pcm = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: UInt32(channelCount),
                    mDataByteSize: UInt32(frames * channelCount * MemoryLayout<Int16>.size),
                    mData: UnsafeMutableRawPointer(scratchPtr)
                )
            )
            var flags = AudioUnitRenderActionFlags()
            let status = getPlayoutData(&flags, timestamp, 0, UInt32(frames), &pcm)

            for (ch, buffer) in abl.enumerated() {
                guard let out = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
                if status != noErr {
                    out.update(repeating: 0, count: Int(frameCount))
                    continue
                }
                let srcCh = min(ch, channelCount - 1)
                for i in 0..<frames {
                    out[i] = Float(scratchPtr[i * channelCount + srcCh]) / 32_768.0
                }
                if frames < Int(frameCount) {
                    (out + frames).update(repeating: 0, count: Int(frameCount) - frames)
                }
            }
            if status != noErr {
                silence.pointee = true
            }
            return noErr
        }

        let newEngine = AVAudioEngine()
        newEngine.attach(sourceNode)
        newEngine.connect(sourceNode, to: newEngine.mainMixerNode, format: format)
        do {
            try newEngine.start()
        } catch {
            Self.logger.warning("AVAudioEngine start failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
        engine = newEngine
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: newEngine,
            queue: nil
        ) { [weak self] _ in
            self?.resumeIfPlaying(forceRestart: true)
        }
        return true
    }

    private func stopEngineLocked() {
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
        engine?.stop()
        engine = nil
    }
}
#endif
