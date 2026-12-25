import Dispatch

/// The clock, the threads, and the executor behind everything here. A test puts a virtual one in its place.
protocol Ticker: Sendable {
    /// The time since some moment.
    var now: Duration { get }
    /// Where tasks run, or nowhere in particular.
    var executor: (any TaskExecutor)? { get }
    func sleep(_ time: Duration) async throws
    /// Runs something that may block its thread, after whatever went to the same queue before.
    func block(on queue: DispatchQueue, _ step: @escaping @Sendable () -> Void)
}

enum Time {
    @TaskLocal static var ticker: any Ticker = Real()

    static var now: Duration { ticker.now }

    static func sleep(_ time: Duration) async throws { try await ticker.sleep(time) }
}

private struct Real: Ticker {
    private static let start = ContinuousClock.now

    var now: Duration { Self.start.duration(to: .now) }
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
    var milliseconds: Int64 {
        let (seconds, rest) = components
        return seconds.multipliedReportingOverflow(by: 1000).partialValue + rest / 1_000_000_000_000_000
    }
}
