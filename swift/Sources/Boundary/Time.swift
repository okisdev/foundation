import Dispatch
import Foundation

/// The clock, the threads, and the executor behind everything here. A test puts a virtual one in its place.
protocol Ticker: Sendable {
    /// The time since some moment.
    var now: Duration { get }
    /// The time of day, in milliseconds since 1970, for what outlives the program. It can jump.
    var date: Int64 { get }
    /// Where tasks run, or nowhere in particular.
    var executor: (any TaskExecutor)? { get }
    func sleep(_ time: Duration) async throws
    /// Runs something that may block its thread, after whatever went to the same queue before.
    func block(on queue: DispatchQueue, _ step: @escaping @Sendable () -> Void)
}

enum Time {
    @TaskLocal static var ticker: any Ticker = Real()

    static var now: Duration { ticker.now }

    static var date: Int64 { ticker.date }

    static func sleep(_ time: Duration) async throws { try await ticker.sleep(time) }
}

private struct Real: Ticker {
    private static let start = ContinuousClock.now

    var now: Duration { Self.start.duration(to: .now) }
    var date: Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded(.down)) }
    var executor: (any TaskExecutor)? { nil }

    func sleep(_ time: Duration) async throws {
        // A longer one would not fit into the clock.
        try await Task.sleep(for: min(time, .seconds(86_400 * 365 * 30)))
    }

    func block(on queue: DispatchQueue, _ step: @escaping @Sendable () -> Void) {
        queue.async(execute: step)
    }
}

/// Starts something that its caller does not wait for. Whoever starts it says how it ends.
@discardableResult
func spawn(_ work: @escaping @concurrent @Sendable () async -> Void) -> Task<Void, Never> {
    Task(executorPreference: Time.ticker.executor, operation: work)
}

extension Duration {
    /// In milliseconds, for what is counted with other times. More than a century is a mistake or means for ever, and would not fit.
    var countable: Int64 { Swift.min(self, .seconds(Int64(86_400) * 36_500)).milliseconds }

    var milliseconds: Int64 {
        // One that does not fit counts as the longest that does.
        let longest = Duration.seconds(Int64.max / 1000 - 1)
        let (seconds, rest) = Swift.min(Swift.max(self, .zero - longest), longest).components
        return seconds * 1000 + rest / 1_000_000_000_000_000
    }
}
