import Foundation
import Synchronization
import Testing

@testable import Boundary

/// Runs tasks one after another on one thread, with a clock that jumps to the next thing that waits for it once nobody has anything to do.
final class Simulation: TaskExecutor, Ticker {
    private struct State {
        var now = Duration.zero
        var jobs: [UnownedJob] = []
        var sleepers: [(wake: Duration, id: Int, continuation: CheckedContinuation<Bool, Never>)] = []
        var lastID = 0
    }

    private let state = Mutex(State())

    var now: Duration { state.withLock { $0.now } }
    var executor: (any TaskExecutor)? { self }

    func enqueue(_ job: consuming ExecutorJob) {
        let job = UnownedJob(job)
        state.withLock { $0.jobs.append(job) }
    }

    func block(on _: DispatchQueue, _ step: @escaping @Sendable () -> Void) { step() }

    func sleep(_ time: Duration) async throws {
        try Task.checkCancellation()
        let id = state.withLock { state in
            state.lastID += 1
            return state.lastID
        }
        let isOver = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let isCancelled = state.withLock { state in
                    if Task.isCancelled { return true }
                    state.sleepers.append((state.now + max(.zero, time), id, continuation))
                    return false
                }
                if isCancelled { continuation.resume(returning: false) }
            }
        } onCancel: {
            let sleeper = state.withLock { state in
                state.sleepers.firstIndex { $0.id == id }.map { state.sleepers.remove(at: $0) }
            }
            sleeper?.continuation.resume(returning: false)
        }
        if !isOver { throw CancellationError() }
    }

    func sleep(until moment: Duration) async throws { try await sleep(moment - now) }

    /// The whole program stands still for this long.
    func freeze(_ time: Duration) { state.withLock { $0.now += time } }

    /// Runs the body, and fails when everything waits for something that never comes.
    static func run<Result: Sendable>(
        _ body: @escaping @concurrent @Sendable (Simulation) async throws -> Result
    ) async throws -> Result {
        let simulation = Simulation()
        let result = Once<Swift.Result<Result, any Error>>()
        Time.$ticker.withValue(simulation) {
            _ = Task(executorPreference: simulation) {
                do { result.settle(.success(try await body(simulation))) } catch { result.settle(.failure(error)) }
            }
        }
        Thread.detachNewThread {
            while result.value == nil {
                if !simulation.step() { result.settle(.failure(Stuck())) }
            }
        }
        return try await result.wait().get()
    }

    struct Stuck: Error {}

    private func step() -> Bool {
        if let job = state.withLock({ $0.jobs.isEmpty ? nil : $0.jobs.removeFirst() }) {
            job.runSynchronously(on: asUnownedTaskExecutor())
            return true
        }
        let sleeper = state.withLock { state in
            let next = state.sleepers.indices.min { one, two in
                (state.sleepers[one].wake, state.sleepers[one].id) < (state.sleepers[two].wake, state.sleepers[two].id)
            }
            return next.map { next in
                let sleeper = state.sleepers.remove(at: next)
                state.now = max(state.now, sleeper.wake)
                return sleeper
            }
        }
        sleeper?.continuation.resume(returning: true)
        return sleeper != nil
    }
}
