import Synchronization

private let longestWait = Duration.seconds(30)
/// After a run this long, the next wait is a short one again.
private let steady = Duration.seconds(60)
/// After a run this long, the count of restarts starts again. Work that dies every two minutes is broken.
private let recovered = Duration.seconds(600)
/// How long a run that has to end gets to clean up.
private let lastStep = Duration.seconds(1)
/// How often a run is looked at within the silence its owner accepts. A look that comes late by more than the time between two means that the whole program stood still.
private let looks = 4

/// Starts work, and starts it again when a run fails or goes silent.
///
/// ```swift
/// let sync = work("sync", quiet: .seconds(60), needs: [.network()]) { run in
///     while true {
///         run.alive()
///         try await store.sync()
///         try await Task.sleep(for: .seconds(30))
///     }
/// }
/// ```
///
/// A run is asked to end by cancelling its task. Swift cannot end one that ignores that. Such a run is left behind, and nothing it does afterwards counts. A trap, such as an index out of range, ends the whole program, so nothing in it can start the work again.
///
/// - Parameters:
///   - name: What the program calls it. A record of its failures begins with it, see ``Log``.
///   - quiet: The longest silence that its owner accepts.
///   - restarts: How many restarts in a row are allowed. `.max` fits work that only follows something that can be away for hours, such as a server.
///   - needs: While one of these is missing, the work rests. When it is back, the work starts at once with a count of zero, also after it was given up.
public func work(
    _ name: String, quiet: Duration, restarts: Int = 5, needs: [Need] = [],
    _ body: @escaping @Sendable (Worker.Run) async throws -> Void
) -> Worker {
    precondition(quiet > .zero && restarts >= 0, "work needs a silence above zero and no negative restarts")
    return Worker(Plan(name: name, quiet: quiet, restarts: restarts, needs: needs, body: body))
}

private struct Plan: Sendable {
    let name: String
    let quiet: Duration
    let restarts: Int
    let needs: [Need]
    let body: @Sendable (Worker.Run) async throws -> Void

    /// What the first thing that is missing says about it.
    var missing: Failure? { needs.lazy.compactMap(\.failure).first }
    /// How often anything went missing so far.
    var gaps: Int { needs.reduce(0) { $0 + $1.gaps } }
}

/// The handle of supervised work. Letting go of it ends the work.
public final class Worker: Sendable {
    /// What supervised work is doing. Its JSON is the same in every implementation of the standard.
    public enum Status: Equatable, Sendable {
        /// It is running, after this many restarts in a row.
        case running(restarts: Int)
        /// It failed and starts again soon.
        case waiting(restarts: Int, Failure)
        /// It failed too often and nobody is trying any more.
        case failed(restarts: Int, Failure)
        /// Something it needs is missing. It starts again when that is back.
        case resting(Failure)
        /// It finished what it had to do.
        case done
        /// Its owner stopped it.
        case stopped
    }

    /// How work came to its end.
    public enum Ended: Sendable {
        /// It ended when it was asked to, or before.
        case itself
        /// It did not end in time and was left behind.
        case forced
    }

    /// One run of supervised work. Its task is cancelled when it has to end.
    public final class Run: Sendable {
        fileprivate let last = Mutex(Time.now)

        /// Gives a sign of life. Call it where the work moves forward, never on a timer beside it.
        public func alive() {
            let now = Time.now
            last.withLock { $0 = now }
        }
    }

    /// Follows what it is doing. It outlives the worker and keeps its last status.
    public let latest = Latest(Status.running(restarts: 0))
    private let inbox: AsyncStream<Event>.Continuation
    private let ended = Once<Void>()

    fileprivate init(_ plan: Plan) {
        let (events, inbox) = AsyncStream.makeStream(of: Event.self)
        self.inbox = inbox
        let unsubscribes = plan.needs.map { $0.subscribe { inbox.yield(.needs) } }
        if let failure = plan.missing { latest.set(.resting(failure)) }
        let supervisor = Supervisor(plan: plan, latest: latest, inbox: inbox)
        spawn { [ended] in
            await supervisor.run(events)
            unsubscribes.forEach { $0() }
            ended.settle(())
        }
    }

    deinit {
        inbox.yield(.stop)
        inbox.yield(.letGo)
    }

    /// What it is doing now.
    public var status: Status { latest.value }

    /// Asks the work to end, waits this long, and then leaves it behind.
    @discardableResult
    public func stop(within: Duration) async -> Ended {
        inbox.yield(.stop)
        // Also when the task of the caller is cancelled, because then there is just as much to clean up.
        let how = Once<Ended>()
        ended.then { how.settle(.itself) }
        let timer = spawn { if (try? await Time.sleep(within)) != nil { how.settle(.forced) } }
        defer { timer.cancel() }
        guard await how.wait() == .forced else { return .itself }
        inbox.yield(.letGo)
        await ended.wait()
        return .forced
    }
}

private enum Event: Sendable {
    /// A run came to its end, with the failure if there was one.
    case ended(run: Int, Failure?)
    case timer(Int)
    /// Something the work needs went missing or came back.
    case needs
    /// The owner asks the work to end.
    case stop
    /// The owner waits no longer.
    case letGo
}

/// How one run came to its end.
private enum End {
    case done
    case failed(Failure, lasted: Duration)
    case stopped
    /// Something it needs went missing.
    case rests
}

/// Everything that can happen comes through one inbox, one after another.
private final class Supervisor: Sendable {
    private let plan: Plan
    private let latest: Latest<Worker.Status>
    private let inbox: AsyncStream<Event>.Continuation

    init(plan: Plan, latest: Latest<Worker.Status>, inbox: AsyncStream<Event>.Continuation) {
        self.plan = plan
        self.latest = latest
        self.inbox = inbox
    }

    func run(_ stream: AsyncStream<Event>) async {
        var events = Events(stream.makeAsyncIterator(), inbox)
        var restarts = 0
        var waits = 0
        while true {
            // Counted first, so that a gap that begins right after this is not missed.
            let gaps = plan.gaps
            if let failure = plan.missing {
                latest.set(.resting(failure))
                while plan.missing == failure {
                    if await events.isStop(events.next()) { return latest.set(.stopped) }
                }
                (restarts, waits) = (0, 0)
                continue
            }
            latest.set(.running(restarts: restarts))
            let end = await oneRun(&events, gaps)
            guard case .failed(let failure, let lasted) = end else {
                switch end {
                case .done: return latest.set(.done)
                case .stopped: return latest.set(.stopped)
                case .rests, .failed: (restarts, waits) = (0, 0)
                }
                continue
            }
            if lasted >= steady { waits = 0 }
            if lasted >= recovered { restarts = 0 }
            let gaveUp = restarts >= plan.restarts
            latest.set(
                gaveUp ? .failed(restarts: restarts, failure) : .waiting(restarts: restarts, failure))
            if gaveUp {
                Log.error(
                    plan.name, "it failed too often and was given up", with: ["restarts": .number(restarts)],
                    failure: failure)
            } else {
                Log.warning(
                    plan.name, "it failed and starts again", with: ["restarts": .number(restarts)], failure: failure)
            }
            if gaveUp, plan.needs.isEmpty { return }
            restarts += 1
            waits += 1
            let again = gaveUp ? nil : events.timer(after: backoff(waits, longest: longestWait))
            waiting: while plan.gaps == gaps {
                switch await events.next() {
                case .timer(again): break waiting
                case .stop, .letGo: return gaveUp ? () : latest.set(.stopped)
                default: break
                }
            }
            if plan.gaps != gaps { (restarts, waits) = (0, 0) }
        }
    }

    private func oneRun(_ events: inout Events, _ gaps: Int) async -> End {
        let run = Worker.Run()
        let started = Time.now
        let id = events.newID()
        let task = spawn { [plan, inbox] in
            do {
                try await plan.body(run)
                inbox.yield(.ended(run: id, nil))
            } catch {
                inbox.yield(.ended(run: id, Failure(error)))
            }
        }
        // Nothing the run started goes on after it.
        defer { task.cancel() }
        let pause = plan.quiet / looks
        var counted = started
        var due = started + pause
        var look = events.timer(after: pause)
        func lasted() -> Duration { run.last.withLock { $0 } - started }

        while true {
            switch await events.next() {
            case .ended(id, let failure): return failure.map { .failed($0, lasted: lasted()) } ?? .done
            case .stop:
                task.cancel()
                return await stopped(&events, id)
            case .letGo: return .stopped
            case .needs where plan.gaps != gaps:
                task.cancel()
                return await ended(&events, id) ?? .rests
            case .timer(look):
                let now = Time.now
                if now - due > pause { counted = now }
                let end = max(run.last.withLock { $0 }, counted) + plan.quiet
                if now >= end {
                    task.cancel()
                    if let stopped = await ended(&events, id) { return stopped }
                    let failure = Failure(.timeout, "no sign of life for \(plan.quiet.milliseconds) ms")
                    return .failed(failure, lasted: lasted())
                }
                due = min(end, now + pause)
                look = events.timer(after: due - now)
            default: break
            }
        }
    }

    /// Waits a moment for the end of a run, so that the next one does not meet it. Returns an end only when the owner stopped the work meanwhile.
    private func ended(_ events: inout Events, _ id: Int) async -> End? {
        let late = events.timer(after: lastStep)
        while true {
            switch await events.next() {
            case .ended(id, _), .timer(late): return nil
            case .stop: return await stopped(&events, id)
            case .letGo: return .stopped
            default: break
            }
        }
    }

    /// Waits for the end of a run for as long as the owner does.
    private func stopped(_ events: inout Events, _ id: Int) async -> End {
        while true {
            switch await events.next() {
            case .ended(id, _), .letGo: return .stopped
            default: break
            }
        }
    }
}

private struct Events {
    private var iterator: AsyncStream<Event>.AsyncIterator
    private let inbox: AsyncStream<Event>.Continuation
    private var lastID = 0
    private var timer: Task<Void, Never>?

    init(_ iterator: AsyncStream<Event>.AsyncIterator, _ inbox: AsyncStream<Event>.Continuation) {
        self.iterator = iterator
        self.inbox = inbox
    }

    mutating func next() async -> Event { await iterator.next(isolation: #isolation) ?? .letGo }

    func isStop(_ event: Event) -> Bool {
        switch event {
        case .stop, .letGo: true
        default: false
        }
    }

    mutating func newID() -> Int {
        lastID += 1
        return lastID
    }

    /// Only the last one that was set still counts.
    mutating func timer(after time: Duration) -> Int {
        timer?.cancel()
        let id = newID()
        timer = spawn { [inbox] in
            if (try? await Time.sleep(time)) != nil { inbox.yield(.timer(id)) }
        }
        return id
    }
}

extension Worker.Status: Codable {
    private enum Keys: CodingKey {
        case state, restarts, failure
    }

    private enum State: String, Codable {
        case running, waiting, failed, resting, done, stopped
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        func restarts() throws -> Int { try fields.decode(Int.self, forKey: .restarts) }
        func failure() throws -> Failure { try fields.decode(Failure.self, forKey: .failure) }
        self =
            switch try fields.decode(State.self, forKey: .state) {
            case .running: .running(restarts: try restarts())
            case .waiting: .waiting(restarts: try restarts(), try failure())
            case .failed: .failed(restarts: try restarts(), try failure())
            case .resting: .resting(try failure())
            case .done: .done
            case .stopped: .stopped
            }
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: Keys.self)
        let (state, restarts, failure): (State, Int?, Failure?) =
            switch self {
            case .running(let restarts): (.running, restarts, nil)
            case .waiting(let restarts, let failure): (.waiting, restarts, failure)
            case .failed(let restarts, let failure): (.failed, restarts, failure)
            case .resting(let failure): (.resting, nil, failure)
            case .done: (.done, nil, nil)
            case .stopped: (.stopped, nil, nil)
            }
        try fields.encode(state, forKey: .state)
        try fields.encodeIfPresent(restarts, forKey: .restarts)
        try fields.encodeIfPresent(failure, forKey: .failure)
    }
}

/// A queue with room for `capacity` items, named for the failures it gives.
///
/// Whoever reads it goes over it with `for await`, until it is closed and empty or the task of the reader is cancelled.
public final class Queue<Item: Sendable>: Sendable, AsyncSequence {
    public typealias Failure = Never

    private struct State {
        var items: [Item] = []
        var senders: [(id: Int, item: Item, place: Once<Bool>)] = []
        var readers: [(id: Int, next: Once<Item?>)] = []
        var lastID = 0
        var isClosed = false
    }

    private let name: String
    private let capacity: Int
    private let state = Mutex(State())

    public init(_ name: String, capacity: Int) {
        precondition(capacity > 0, "a queue needs room for one item")
        self.name = name
        self.capacity = capacity
    }

    /// Adds an item, and waits at most this long for room.
    public func send(_ item: Item, within: Duration) async throws(Boundary.Failure) {
        let place = Once<Bool>()
        do {
            try await call(name, within: within) { [self] _ in
                let id = put(item, place)
                let isAccepted = await withTaskCancellationHandler {
                    await place.wait()
                } onCancel: {
                    state.withLock { $0.senders.removeAll { $0.id == id } }
                }
                guard isAccepted else { throw Boundary.Failure(.refused, "nobody reads it any more") }
            }
        } catch {
            // It takes the place away from the item, unless the item is in the queue already, however late that is noticed.
            guard place.settle(false) || place.value == false else { return }
            guard error.kind == .timeout else { throw error }
            throw Boundary.Failure(.timeout, "it stayed full, \(error.reason)").by(name)
        }
    }

    /// Adds an item when there is room now, and returns whether there was.
    func offer(_ item: Item) -> Bool {
        let (isTaken, reader) = state.withLock { state -> (Bool, Once<Item?>?) in
            if state.isClosed { return (false, nil) }
            if !state.readers.isEmpty { return (true, state.readers.removeFirst().next) }
            guard state.items.count < capacity else { return (false, nil) }
            state.items.append(item)
            return (true, nil)
        }
        reader?.settle(item)
        return isTaken
    }

    private func put(_ item: Item, _ place: Once<Bool>) -> Int {
        let (id, reader) = state.withLock { state -> (Int, Once<Item?>?) in
            state.lastID += 1
            if state.isClosed {
                place.settle(false)
            } else if state.readers.isEmpty, state.items.count >= capacity {
                state.senders.append((state.lastID, item, place))
            } else if place.settle(true) {
                // Only now, because a sender that gave up in this moment must not use up a reader or a place.
                if !state.readers.isEmpty { return (state.lastID, state.readers.removeFirst().next) }
                state.items.append(item)
            }
            return (state.lastID, nil)
        }
        reader?.settle(item)
        return id
    }

    /// Takes the next item, or nothing once the queue is closed and empty or the task of the caller is cancelled.
    public func take() async -> Item? {
        let next = Once<Item?>()
        let id = state.withLock { state -> Int in
            state.lastID += 1
            if !state.items.isEmpty {
                next.settle(state.items.removeFirst())
                while !state.senders.isEmpty {
                    let sender = state.senders.removeFirst()
                    // One that gave up in this moment has no item any more.
                    if sender.place.settle(true) {
                        state.items.append(sender.item)
                        break
                    }
                }
            } else if state.isClosed || Task.isCancelled {
                next.settle(nil)
            } else {
                state.readers.append((state.lastID, next))
            }
            return state.lastID
        }
        return await withTaskCancellationHandler {
            await next.wait()
        } onCancel: {
            let isWaiting = state.withLock { state in
                let count = state.readers.count
                state.readers.removeAll { $0.id == id }
                return state.readers.count < count
            }
            if isWaiting { next.settle(nil) }
        }
    }

    /// Says that nobody sends or reads any more. What is in it can still be taken.
    public func close() {
        let (senders, readers) = state.withLock { state in
            state.isClosed = true
            defer { (state.senders, state.readers) = ([], []) }
            return (state.senders, state.readers)
        }
        senders.forEach { $0.place.settle(false) }
        readers.forEach { $0.next.settle(nil) }
    }

    public struct AsyncIterator: AsyncIteratorProtocol {
        fileprivate let queue: Queue
        public mutating func next() async -> Item? { await queue.take() }
    }

    public func makeAsyncIterator() -> AsyncIterator { AsyncIterator(queue: self) }
}
