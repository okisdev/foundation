import Foundation
import Synchronization

private let longestWait = Duration.seconds(5)

/// One attempt of a call.
public struct Attempt: Sendable {
    /// Which attempt this is, starting at 1.
    public let number: Int
    let deadline: Duration

    /// The time left for this attempt and every later one, for a peer that wants to be told.
    public var remaining: Duration { max(.zero, deadline - Time.now) }
}

/// Makes one call to `peer`, a name a person knows. It answers or fails `within` this time, whatever the operation does.
///
/// ```swift
/// let rows = try await call("database", within: .seconds(2)) { _ in try await client.rows() }
/// ```
///
/// Cancelling the task of the caller ends the call. In both cases the task of the operation is cancelled, and one that ignores that is left behind.
///
/// - Parameters:
///   - attempts: Says that the call is safe to try this many times in all. Only a failure that can pass is tried again.
///   - pace: What it shares with the other calls to the same account at the same service, so that a wait which the peer names holds for all of them.
public func call<Answer: Sendable>(
    _ peer: String,
    within: Duration,
    attempts: Int = 1,
    pace: Pace? = nil,
    _ operation: @escaping @Sendable (Attempt) async throws -> Answer
) async throws(Failure) -> Answer {
    precondition(attempts > 0, "a call is tried at least once")
    let deadline = Time.now + within
    let progress = Mutex((number: 0, last: Failure?.none))
    let outcome = Once<Result<Answer, Failure>>()

    let late: @Sendable () -> Failure = {
        let before = progress.withLock { $0.last }.map { ", and before that: \($0.reason)" } ?? ""
        return Failure(.timeout, "no answer within \(within.milliseconds) ms\(before)")
    }
    let work = spawn {
        let result = await repeated(attempts, deadline, pace, operation) { number, last in
            progress.withLock { $0 = (number, last) }
        }
        // An operation that kept its thread busy came back before the timer was looked at.
        outcome.settle(Time.now > deadline ? .failure(late()) : result)
    }
    let timer = spawn {
        if (try? await Time.sleep(deadline - Time.now)) != nil { outcome.settle(.failure(late())) }
    }
    defer {
        work.cancel()
        timer.cancel()
    }
    let result = await withTaskCancellationHandler {
        await outcome.wait()
    } onCancel: {
        outcome.settle(.failure(Failure(.cancelled, "the caller went away")))
    }
    switch result {
    case .success(let answer): return answer
    case .failure(let failure): throw failure.by(peer, attempts: progress.withLock { $0.number })
    }
}

private func repeated<Answer: Sendable>(
    _ attempts: Int,
    _ deadline: Duration,
    _ pace: Pace?,
    _ operation: @Sendable (Attempt) async throws -> Answer,
    _ note: (_ number: Int, _ last: Failure?) -> Void
) async -> Result<Answer, Failure> {
    var number = 1
    var last: Failure?
    while true {
        while let (until, words) = pace?.held {
            let (left, remaining) = (until - Time.now, deadline - Time.now)
            guard left < remaining else { return .failure(words) }
            // Not all at the same moment.
            let spread = Int64.random(in: 0...min(100, (remaining - left).milliseconds / 2))
            guard (try? await Time.sleep(left + .milliseconds(spread))) != nil else { return .failure(words) }
        }
        note(number, last)
        do {
            return .success(try await operation(Attempt(number: number, deadline: deadline)))
        } catch {
            let failure = Failure(error)
            pace?.hold(failure)
            let wait = max(backoff(number, longest: longestWait), failure.retryAfter ?? .zero)
            guard failure.kind == .unavailable, number < attempts, wait < deadline - Time.now else {
                return .failure(failure)
            }
            note(number, failure)
            guard (try? await Time.sleep(wait)) != nil, Time.now < deadline else { return .failure(failure) }
            last = failure
            number += 1
        }
    }
}

/// What calls share that a peer counts together, such as all calls with one account. When the peer says how long to wait, all of them do.
///
/// ```swift
/// let pace = Pace()
/// let answer = try await request(URLRequest(url: url), within: .seconds(30), limit: 100_000, pace: pace)
/// ```
public final class Pace: Sendable {
    private let state = Mutex((until: Duration.zero, words: Failure?.none))

    public init() {}

    /// Until when nobody asks, and what the peer said to that. Nothing once that is over.
    fileprivate var held: (until: Duration, words: Failure)? {
        state.withLock { state in
            guard let words = state.words, state.until > Time.now else { return nil }
            return (state.until, words)
        }
    }

    fileprivate func hold(_ failure: Failure) {
        guard failure.kind == .unavailable, let wait = failure.retryAfter, wait > .zero else { return }
        // A peer that names a year is broken.
        let until = Time.now + min(wait, .seconds(86_400))
        state.withLock { if until > $0.until { $0 = (until, failure) } }
    }
}

/// Reads an answer to its end, and stops with a failure once it passes `limit` bytes.
public func read<Chunks: AsyncSequence>(_ chunks: Chunks, limit: Int) async throws(Failure) -> Data
where Chunks.Element == Data {
    var answer = Data()
    do {
        for try await chunk in chunks {
            answer.append(chunk)
            if answer.count > limit { throw tooLarge(limit) }
        }
        // A stream ends without a word when its task is cancelled.
        try Task.checkCancellation()
    } catch {
        throw Failure(error)
    }
    return answer
}

func tooLarge(_ limit: Int) -> Failure {
    Failure(.tooLarge, "the answer is larger than \(limit) bytes")
}

/// The wait after the given failure in a row: `first` doubling up to `longest`, at a random length between half of that and all of it.
func backoff(_ failures: Int, first: Int64 = 100, longest: Duration) -> Duration {
    // With 64 bits, because a number of an older watch has 32.
    let full = min(first << min(failures - 1, 32), longest.milliseconds)
    return .milliseconds(Int64.random(in: full / 2...full))
}
