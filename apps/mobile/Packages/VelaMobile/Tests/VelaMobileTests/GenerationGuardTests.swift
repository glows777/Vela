import Foundation
import Testing
@testable import VelaProtocol

@Suite("GenerationGuard & KeyedGenerationGuard Concurrency Isolation")
struct GenerationGuardTests {
    @Test("GenerationGuard issues strictly monotonic comparable tokens and invalidates prior generations")
    func monotonicTokenLifecycle() {
        var guardState = GenerationGuard()
        let initial = guardState.current
        #expect(guardState.isCurrent(initial))

        let t1 = guardState.next()
        #expect(t1 > initial)
        #expect(!guardState.isCurrent(initial))
        #expect(guardState.isCurrent(t1))

        let t2 = guardState.next()
        #expect(t2 > t1)
        #expect(!guardState.isCurrent(t1))
        #expect(guardState.isCurrent(t2))

        guardState.invalidate()
        #expect(!guardState.isCurrent(t2))
        #expect(guardState.current > t2)
    }

    @Test("isCurrentAndActive rejects cancelled tasks even when generation token still matches")
    func cancelledTaskRejectedEvenIfCurrent() async {
        var guardState = GenerationGuard()
        let token = guardState.next()
        #expect(guardState.isCurrentAndActive(token))

        let snapshot = guardState
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return (snapshot.isCurrent(token), snapshot.isCurrentAndActive(token))
        }
        let (isCurrent, isCurrentAndActive) = await task.value
        #expect(isCurrent)
        #expect(!isCurrentAndActive)
    }

    @Test("KeyedGenerationGuard isolates per-key tokens across concurrent targets and clears cleanly")
    func keyedGuardIsolation() {
        var keyed = KeyedGenerationGuard<String>()
        #expect(keyed.current(for: "t-a") == nil)

        let a1 = keyed.next(for: "t-a")
        let b1 = keyed.next(for: "t-b")
        #expect(keyed.isCurrent(a1, for: "t-a"))
        #expect(keyed.isCurrent(b1, for: "t-b"))

        let a2 = keyed.next(for: "t-a")
        #expect(!keyed.isCurrent(a1, for: "t-a"))
        #expect(keyed.isCurrent(a2, for: "t-a"))
        #expect(keyed.isCurrent(b1, for: "t-b"))

        keyed.invalidate(for: "t-b")
        #expect(!keyed.isCurrent(b1, for: "t-b"))
        #expect(keyed.isCurrent(a2, for: "t-a"))

        keyed.removeAll()
        #expect(!keyed.isCurrent(a2, for: "t-a"))
        #expect(keyed.current(for: "t-a") == nil)
    }

    @Test("Out-of-order slow async response is discarded once a newer generation supersedes it")
    func outOfOrderAsyncRaceIsolation() async {
        actor RaceHarness {
            var guardState = GenerationGuard()
            var latestValue: String?

            func startRefresh(value: String, delayMs: Int) async {
                let token = guardState.next()
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard guardState.isCurrentAndActive(token) else { return }
                latestValue = value
            }
        }

        let harness = RaceHarness()
        async let slowOld: Void = harness.startRefresh(value: "stale-old", delayMs: 80)
        try? await Task.sleep(for: .milliseconds(15))
        async let fastNew: Void = harness.startRefresh(value: "fresh-new", delayMs: 10)
        _ = await (slowOld, fastNew)

        #expect(await harness.latestValue == "fresh-new")
    }
}
