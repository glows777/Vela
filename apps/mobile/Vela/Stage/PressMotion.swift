import Foundation
import simd

func smooth(_ start: Float, _ end: Float, _ value: Float) -> Float {
    let t = min(1, max(0, (value - start) / (end - start)))
    return t * t * (3 - 2 * t)
}

enum PressPage: Int, CaseIterable {
    case meet, topic, result

    var title: String {
        switch self {
        case .meet: String(localized: "Meet Vela.")
        case .topic: String(localized: "One task per topic.")
        case .result: String(localized: "See the result.")
        }
    }

    var body: String {
        switch self {
        case .meet: String(localized: "Your AI coworker, right in\nyour group chat.")
        case .topic: String(localized: "Follow each step without\ncrowding the group chat.")
        case .result: String(localized: "Review the work in the topic.\nReply there to keep going.")
        }
    }

    var artwork: String {
        switch self {
        case .meet: "dusk"
        case .topic: "night"
        case .result: "dawn"
        }
    }
}

/// Only the active scene advances this clock. The paper, controls, text and
/// tear all use the same position, including when a swipe interrupts a feed.
struct PressMotion {
    enum Phase { case tour, tearing, draft }
    enum Part { case paper, key, dial, plane }
    enum Cue: String, CaseIterable { case click, feed, tear }

    private struct Feed {
        let start: Float
        let duration: Float
        let interactive: Bool
        var elapsed: Float = 0
    }

    private struct Contact {
        let start: Float
        let part: Part
        var horizontal: Bool?
    }

    static let openingDuration: Float = 1.055
    static let tearDuration: Float = 1
    static let flightDuration: Float = 1.59

    private(set) var phase: Phase = .tour
    private(set) var page: Float = 0
    private(set) var target = PressPage.meet
    private(set) var time: Float = 0
    private(set) var opening: Float = 0
    private(set) var tear: Float = 0
    private(set) var pressure: Float = 0
    private(set) var flight: Float = 1
    private(set) var speed: Float = 0
    private(set) var paused = false
    private var previousRoll: Float = -0.679
    private var feed: Feed?
    private var contact: Contact?

    var roll: Float { page - (1 - smooth(0.024, 0.748, opening)) * 0.679 }
    var selected: PressPage { Self.nearest(page) }
    var busy: Bool { feed != nil || contact != nil || flight < 1 || opening < 1 || phase == .tearing }

    init(completed: Bool = false, paused: Bool = false) {
        self.paused = paused
        if paused || completed { opening = 1 }
        if completed {
            phase = .draft
            page = 2
            target = .result
            tear = 1
        }
    }

    mutating func pause(_ enabled: Bool) {
        paused = enabled
        guard enabled else {
            previousRoll = roll
            return
        }
        opening = 1
        flight = 1
        pressure = 0
        speed = 0
        contact = nil
        feed = nil
        page = Float(target.rawValue)
        if phase == .tearing {
            tear = 1
            phase = .draft
        }
    }

    @discardableResult
    mutating func turn(to destination: PressPage, interactive: Bool = false) -> Cue? {
        guard phase == .tour else { return nil }
        contact = nil
        let changed = destination != target
        target = destination
        let delta = abs(Float(destination.rawValue) - page)
        if paused || delta < 0.0001 {
            page = Float(destination.rawValue)
            feed = nil
        } else {
            let duration = interactive ? 0.48 + 0.196 * delta : 0.752 + 0.123 * max(0, delta - 1)
            feed = Feed(start: page, duration: duration, interactive: interactive)
            if changed { pressure = 1 }
        }
        return changed ? .feed : nil
    }

    @discardableResult
    mutating func advance() -> Cue? {
        guard phase == .tour else { return nil }
        // Use the page the user can see. Rapid taps must not skip a page.
        switch selected {
        case .meet: return turn(to: .topic)
        case .topic: return turn(to: .result)
        case .result:
            guard target == .result else { return turn(to: .result) }
            contact = nil
            feed = nil
            page = 2
            phase = paused ? .draft : .tearing
            tear = paused ? 1 : 0
            pressure = paused ? 0 : 1
            flight = 1
            return .tear
        }
    }

    mutating func begin(_ part: Part) {
        guard phase == .tour, contact == nil else { return }
        contact = Contact(start: page, part: part)
        feed = nil
        if part == .key && !paused { pressure = 1 }
    }

    /// Translation is in screen widths. Lock to the initial axis, then use
    /// shorter travel for the thumbwheel than for a page swipe.
    mutating func drag(_ translation: SIMD2<Float>) {
        guard var touch = contact else { return }
        if touch.horizontal == nil {
            guard simd_length(translation) > 0.013 else { return }
            touch.horizontal = abs(translation.x) > abs(translation.y)
            contact = touch
        }
        let dx = touch.horizontal == true
        let span: Float = touch.part == .dial ? 0.359 : (dx ? 0.753 : 0.427)
        let offset = -(dx ? translation.x : translation.y) / span
        let proposed = touch.start + max(-1, min(1, offset))
        let edge = min(2, max(0, proposed))
        let value = edge + max(-0.08, min(0.08, (proposed - edge) * 0.176))
        page = paused ? Float(Self.nearest(value).rawValue) : value
    }

    @discardableResult
    mutating func release(velocity: SIMD2<Float> = .zero, cancelled: Bool = false) -> Cue? {
        guard let touch = contact else { return nil }
        contact = nil
        if !cancelled && touch.horizontal == nil {
            if touch.part == .key || touch.part == .dial { return advance() }
            if touch.part == .plane && !paused {
                flight = 0
                turn(to: target, interactive: true)
                return .click
            }
        }
        let v = touch.horizontal == true ? velocity.x : velocity.y
        let diff = page - touch.start
        var end = touch.start.rounded()
        if !cancelled && touch.horizontal != nil && (abs(diff) > 0.214 || abs(v) > 0.84) {
            end += abs(v) > 0.84 ? (v < 0 ? 1 : -1) : (diff > 0 ? 1 : -1)
        }
        return turn(to: Self.nearest(end), interactive: true)
    }

    static func nearest(_ position: Float) -> PressPage {
        if position < 0.5 { return .meet }
        if position < 1.5 { return .topic }
        return .result
    }

    mutating func tick(_ dt: Float) {
        guard !paused, phase != .draft, dt > 0 else { return }
        time += dt
        opening = min(1, opening + dt / Self.openingDuration)
        flight = min(1, flight + dt / Self.flightDuration)
        if var transition = feed {
            transition.elapsed += dt
            let x = min(transition.elapsed / transition.duration, 1)
            let distance = Float(target.rawValue) - transition.start
            let eased =
                transition.interactive
                ? 1 - pow(1 - x, 3)
                : (1 - exp(-6.81 * x) * (1 + 6.81 * x)) / (1 - exp(-6.81) * 7.81)
            page = transition.start + distance * eased
            feed = x == 1 ? nil : transition
        }
        if phase == .tearing {
            tear = min(1, tear + dt / Self.tearDuration)
            if tear == 1 { phase = .draft }
        }
        pressure = max(0, pressure - dt * 4.4)
        let velocity = max(-1, min(1, (roll - previousRoll) * 0.26 / dt))
        previousRoll = roll
        speed += (velocity - speed) * (1 - exp(-dt * 13.2))
    }
}
