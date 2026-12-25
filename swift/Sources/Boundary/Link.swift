import Foundation
import Synchronization

/// How many questions of the other side are worked on at a time.
private let mostQuestions = 100
/// How much news can wait to be heard.
private let mostNews = 100
/// How much can wait to be sent. Whoever sends more waits for room.
private let mostUnsent = 256
/// How long the last words may take, and how long the other side may take to close the connection after them.
private let farewell = Duration.seconds(1)

/// A connection that stays open while both sides ask, answer and tell each other things. Letting go of it ends it.
///
/// It does not come back by itself. Open it inside of ``work(quiet:restarts:needs:_:)``, which opens it again:
///
/// ```swift
/// let sync = work(quiet: .seconds(90), restarts: .max, needs: [.network()]) { run in
///     let link = try await Link(
///         "the server", over: WebSocketWire(URLRequest(url: url), limit: 1_000_000), versions: [1],
///         within: .seconds(10), quiet: .seconds(30),
///         catchUp: { link in await store.replace(try await link.ask("everything", within: .seconds(10))) },
///         answer: nil, news: { await store.add($0) }, run: run)
///     try await link.ended()
/// }
/// ```
public final class Link: Sendable {
    private let core: Core
    private let isOwner: Bool

    /// Opens a link: says hello, waits until the other side has, and catches up. It fails when any of that does.
    ///
    /// - Parameters:
    ///   - peer: The other side, in words a person knows. Failures name it.
    ///   - versions: The versions that this program speaks. Both sides take the highest one they share.
    ///   - within: How long opening may take, up to the hello of the other side. What catches up has deadlines of its own.
    ///   - quiet: The longest silence of the other side before the link counts as dead. The other side hears it, and gives signs of life.
    ///   - catchUp: Asks for what is true now, because what was told while there was no link is lost. News waits until this has returned, and the link ends when it throws. `nil` says that this program needs nothing to begin with.
    ///   - answer: Answers a question. It runs beside the others, its task is cancelled when the question is withdrawn, and what it throws is the answer too. With `nil`, this side answers nothing.
    ///   - news: Hears news, one after another. The link ends when it throws. With `nil`, nobody listens.
    ///   - run: The work that the link belongs to, which gets a sign of life for each message.
    public convenience init(
        _ peer: String, over wire: any Wire, versions: Set<Int>, within: Duration, quiet: Duration,
        catchUp: (@Sendable (Link) async throws -> Void)?, answer: (@Sendable (JSON) async throws -> JSON)?,
        news: (@Sendable (JSON) async throws -> Void)?, run: Worker.Run? = nil
    ) async throws(Failure) {
        precondition(!versions.isEmpty && quiet > .zero, "a link needs a version and a silence above zero")
        let core = Core(peer, wire, versions, quiet, answer: answer, news: news, run: run)
        self.init(core, isOwner: true)
        try await core.open(within: within) { try await catchUp?(Link(core, isOwner: false)) }
    }

    private init(_ core: Core, isOwner: Bool) {
        self.core = core
        self.isOwner = isOwner
    }

    deinit { if isOwner { core.end(nil, says: "it was closed") } }

    /// The version that both sides speak.
    public var version: Int { core.version }

    /// Asks a question and waits `within` this time for its answer. When nobody waits any more, the other side hears that and stops its work.
    public func ask(_ question: JSON, within: Duration) async throws(Failure) -> JSON {
        try await call(core.peer, within: within) { [core] attempt in
            try await core.ask(question, within: attempt.remaining)
        }
    }

    /// Tells the other side something, and waits at most this long for room to send it. Whether it arrives, nobody hears.
    public func tell(_ news: JSON, within: Duration) async throws(Failure) {
        try await call(core.peer, within: within) { [core] attempt in
            try await core.send(["news": news], within: attempt.remaining)
        }
    }

    /// Waits until the link has ended. It returns when it was closed here, and throws the reason otherwise.
    public func ended() async throws(Failure) {
        if let failure = await core.failure() { throw failure }
    }

    /// Ends the link, tells the other side, and waits up to a second for it to close the connection.
    public func close() async {
        core.end(nil, says: "it was closed")
        await core.gone.wait()
    }
}

/// A message that waits for its turn. Whoever sends it can take it back until then.
private final class Outgoing: Sendable {
    let text: String
    /// The question of the other side that it answers.
    let answers: Int64?
    /// Nobody waits for more than so many of them.
    let isRefusal: Bool
    /// How it went, once it is handed over.
    let done = Once<Failure?>()
    private let isOpen = Mutex(true)

    init(_ text: String, answers: Int64? = nil, isRefusal: Bool = false) {
        self.text = text
        self.answers = answers
        self.isRefusal = isRefusal
    }

    /// Returns whether it was still to be sent. After that it is not any more.
    func take() -> Bool {
        isOpen.withLock { isOpen in
            defer { isOpen = false }
            return isOpen
        }
    }
}

private final class Core: Sendable {
    typealias Answer = Result<JSON, Failure>

    private struct State {
        var version: Int?
        /// The questions of this side that nobody has answered yet.
        var asked: [Int64: Once<Answer>] = [:]
        var lastID: Int64 = 0
        /// The work on the questions of the other side.
        var answering: [Int64: Task<Void, Never>?] = [:]
        /// The answers that wait for their turn.
        var answers: [Int64: Outgoing] = [:]
        /// How much of that work still runs or waits to send its answer. Some of it can ignore that its question was withdrawn.
        var running = 0
        /// How many questions were refused because there were too many, and the other side has not taken that yet.
        var refusals = 0
        var heard = Time.now
        var said = Time.now
        /// The tasks that belong to the link.
        var tasks: [Task<Void, Never>] = []
        /// Outlives the link by a moment, to see the other side go.
        var reader: Task<Void, Never>?
        var wire: (any Wire)?
        var lastWords: String?
        var end: Failure??
    }

    let peer: String
    /// When the last words are sent and the wire is closed.
    let gone = Once<Void>()
    private let versions: Set<Int>
    private let quiet: Duration
    private let answer: (@Sendable (JSON) async throws -> JSON)?
    private let news: (@Sendable (JSON) async throws -> Void)?
    private let run: Worker.Run?
    private let state: Mutex<State>
    private let opened = Once<Failure?>()
    private let caughtUp = Once<Failure?>()
    private let over = Once<Failure?>()
    /// When the other side has closed the connection.
    private let left = Once<Void>()
    /// When everything that was to be said is said.
    private let written = Once<Void>()
    private let unsent: Queue<Outgoing>
    private let unheard: Queue<JSON>

    init(
        _ peer: String, _ wire: any Wire, _ versions: Set<Int>, _ quiet: Duration,
        answer: (@Sendable (JSON) async throws -> JSON)?, news: (@Sendable (JSON) async throws -> Void)?,
        run: Worker.Run?
    ) {
        self.peer = peer
        self.versions = versions
        self.quiet = quiet
        self.answer = answer
        self.news = news
        self.run = run
        state = Mutex(State(wire: wire))
        unsent = Queue(peer, capacity: mostUnsent)
        unheard = Queue(peer, capacity: mostNews)
        // A task of its own, so that messages do not get mixed up. It has to end after the link, for the last words.
        spawn { [self] in await write(to: wire) }
        let reader = spawn { [self] in await read(from: wire) }
        state.withLock { $0.reader = reader }
    }

    /// Without a version, the link was never handed out.
    var version: Int { state.withLock { $0.version } ?? 0 }

    // MARK: Beginning

    func open(within: Duration, _ catchUp: @escaping @Sendable () async throws -> Void) async throws(Failure) {
        let hello: JSON = [
            "versions": .array(versions.sorted().map { .integer(Int64($0)) }),
            "quiet": .integer(max(quiet.countable, 1)),
        ]
        post(["hello": hello])
        let late = "no hello within \(within.milliseconds) ms"
        guard let failure = await opened.wait(within: within) else {
            if Task.isCancelled {
                end(Failure(.cancelled, "the caller went away"), says: "it was closed")
            } else {
                end(Failure(.timeout, late), says: late)
            }
            throw closed()
        }
        if let failure { throw failure }
        keep { [self] in
            do {
                try await catchUp()
            } catch {
                let failure = Failure(error)
                return end(Failure(failure.kind, "it could not catch up: \(failure)"))
            }
            caughtUp.settle(nil)
            await hear()
        }
        let failed = await withTaskCancellationHandler {
            await caughtUp.wait()
        } onCancel: {
            end(Failure(.cancelled, "the caller went away"), says: "it was closed")
        }
        if let failed { throw failed }
    }

    private func begin(_ hello: JSON) {
        guard case .array(let offered)? = hello["versions"], let quiet = Self.time(hello["quiet"]) else {
            return end(Self.nonsense)
        }
        let theirs = offered.compactMap { version -> Int? in
            if case .integer(let version) = version { Int(exactly: version) } else { nil }
        }
        guard let version = versions.intersection(theirs).max() else {
            let (one, other) = (Self.list(theirs), Self.list(Array(versions)))
            return end(Failure(.refused, "the other side speaks version \(one), and this one speaks \(other)"))
        }
        state.withLock { $0.version = version }
        keep { [self] in await listen() }
        keep { [self] in await giveSigns(every: quiet) }
        opened.settle(nil)
    }

    private static func list(_ versions: [Int]) -> String {
        versions.isEmpty ? "none" : versions.sorted().prefix(20).map(String.init).joined(separator: ", ")
    }

    /// How often the other side wants to hear something: a third of the silence it accepts.
    private static func time(_ quiet: JSON?) -> Duration? {
        let time: Double
        switch quiet {
        case .integer(let quiet)?: time = Double(quiet)
        case .number(let quiet)?: time = quiet
        default: return nil
        }
        guard time > 0 else { return nil }
        // One that wants to hear something all the time must not keep this one busy, and for ever does not fit into a clock.
        return .milliseconds(Int64(min(max(time / 3, 10), 1e12)))
    }

    // MARK: Ending

    /// Ends the link because the other side has, which hears nothing any more.
    private func lost(_ reason: String) { lost(Failure(.unavailable, reason)) }

    private func lost(_ failure: Failure) { finish(failure, nil) }

    /// Ends the link, for this reason or because it was closed here. The other side hears why.
    func end(_ failure: Failure?, says words: String? = nil) { finish(failure, words ?? failure?.reason) }

    private func finish(_ failure: Failure?, _ words: String?) {
        let failure = failure?.by(peer)
        let ended = state.withLock { state -> (State, any Wire)? in
            guard state.end == nil, let wire = state.wire else { return nil }
            defer {
                (state.asked, state.answering, state.tasks, state.wire) = ([:], [:], [], nil)
                state.lastWords = words
                state.end = .some(failure)
            }
            return (state, wire)
        }
        guard let (state, wire) = ended else { return }
        let reason = closed()
        state.asked.values.forEach { $0.settle(.failure(reason)) }
        state.answering.values.forEach { $0?.cancel() }
        state.tasks.forEach { $0.cancel() }
        unheard.close()
        // The writer sends what is left, and the last words after that.
        unsent.close()
        opened.settle(failure ?? reason)
        caughtUp.settle(failure ?? reason)
        over.settle(failure)
        spawn { [gone, written] in
            _ = await written.wait(within: farewell * 2)
            wire.close()
            state.reader?.cancel()
            gone.settle(())
        }
    }

    /// Why nothing can be asked any more.
    private func closed() -> Failure {
        let end = state.withLock { $0.end } ?? nil
        return end ?? Failure(.cancelled, "the link was closed").by(peer)
    }

    /// Why it ended, or nothing when it was closed here.
    func failure() async -> Failure? {
        let done = Once<Failure?>()
        let id = over.then { done.settle($0) }
        defer { over.forget(id) }
        return await withTaskCancellationHandler {
            await done.wait()
        } onCancel: {
            done.settle(Failure(.cancelled, "the caller went away").by(peer))
        }
    }

    /// Runs something that ends with the link.
    private func keep(_ body: @escaping @concurrent @Sendable () async -> Void) {
        let task = spawn(body)
        let isOver = state.withLock { state in
            if state.end == nil { state.tasks.append(task) }
            return state.end != nil
        }
        if isOver { task.cancel() }
    }

    // MARK: Sending

    /// Sends something and waits until it was handed over. When the caller goes away before its turn, it is not sent.
    func send(_ message: JSON, within: Duration) async throws(Failure) {
        let outgoing = Outgoing(try Self.text(message))
        try await enqueue(outgoing, within: within)
        let failure = await withTaskCancellationHandler {
            await outgoing.done.wait()
        } onCancel: {
            _ = outgoing.take()
            outgoing.done.settle(Failure(.cancelled, "the caller went away"))
        }
        if let failure { throw failure }
    }

    private func enqueue(_ outgoing: Outgoing, within: Duration) async throws(Failure) {
        do {
            try await unsent.send(outgoing, within: within)
        } catch {
            throw state.withLock { $0.end != nil } ? closed() : error
        }
    }

    /// Sends something that nobody waits for. When there is no room for it for too long, the other side does not read.
    private func post(_ message: JSON) {
        guard let outgoing = (try? Self.text(message)).map({ Outgoing($0) }), !unsent.offer(outgoing) else { return }
        spawn { [self] in await mustSend(outgoing) }
    }

    private func mustSend(_ outgoing: Outgoing) async {
        do {
            try await unsent.send(outgoing, within: quiet)
        } catch  where error.kind == .timeout {
            lost("it does not take what it is sent")
        } catch {
            // The link has ended.
        }
    }

    private static func text(_ message: JSON) throws(Failure) -> String {
        String(decoding: try message.bytes(), as: UTF8.self)
    }

    private func write(to wire: any Wire) async {
        for await outgoing in unsent {
            if outgoing.isRefusal { state.withLock { $0.refusals -= 1 } }
            if let id = outgoing.answers { state.withLock { _ = $0.answers.removeValue(forKey: id) } }
            guard outgoing.take() else { continue }
            state.withLock { $0.said = Time.now }
            do {
                try await call(peer, within: quiet) { _ in try await wire.send(outgoing.text) }
                outgoing.done.settle(nil)
            } catch {
                // One that has gone says better why, and that can still be on its way.
                _ = await over.wait(within: farewell)
                lost("it does not take what it is sent: \(error.reason)")
                written.settle(())
                outgoing.done.settle(closed())
                // Nobody sends these any more.
                while let left = await unsent.take() { left.done.settle(closed()) }
                return
            }
        }
        if let words = state.withLock({ $0.lastWords }), let text = try? Self.text(["bye": .string(words)]) {
            let isSaid = (try? await call(peer, within: farewell) { _ in try await wire.send(text) }) != nil
            // It may have to tidy up before its connection is gone, or its program is stopped.
            if isSaid { _ = await left.wait(within: farewell) }
        }
        written.settle(())
    }

    private func giveSigns(every time: Duration) async {
        while !Task.isCancelled {
            let left = state.withLock { $0.said } + time - Time.now
            if left > .zero {
                guard (try? await Time.sleep(left)) != nil else { return }
            } else {
                // Whatever waits to be sent is a sign too.
                if unsent.offer(Outgoing(#"{"alive":true}"#)) { state.withLock { $0.said = Time.now } }
                guard (try? await Time.sleep(time)) != nil else { return }
            }
        }
    }

    // MARK: Receiving

    private static let nonsense = Failure(.broken, "it sent something that is no message")

    private func read(from wire: any Wire) async {
        while !Task.isCancelled {
            do {
                guard let text = try await wire.receive() else {
                    left.settle(())
                    return lost("the connection was closed")
                }
                let isOver = state.withLock { state in
                    state.heard = Time.now
                    return state.end != nil
                }
                // Only its end is still of interest.
                if isOver { continue }
                run?.alive()
                take(text)
            } catch {
                let failure = Failure(error)
                guard failure.kind == .unavailable else { return end(failure) }
                left.settle(())
                return lost(failure)
            }
        }
    }

    private func listen() async {
        while !Task.isCancelled {
            let left = state.withLock { $0.heard } + quiet - Time.now
            guard left > .zero else {
                return end(Failure(.timeout, "it was silent for \(quiet.milliseconds) ms"))
            }
            guard (try? await Time.sleep(left)) != nil else { return }
        }
    }

    private func take(_ text: String) {
        guard let message = try? JSON(reading: Data(text.utf8)), case .object(let fields) = message
        else { return end(Self.nonsense) }
        if case .string(let words)? = fields["bye"] {
            return lost("the other side ended it: \(words)")
        }
        let isOpen = state.withLock { $0.version != nil }
        if let hello = fields["hello"] { return isOpen ? end(Self.nonsense) : begin(hello) }
        guard isOpen else { return end(Failure(.broken, "it did not begin with a hello")) }
        if case .integer(let id)? = fields["id"] {
            if let question = fields["ask"] { return work(on: question, id) }
            if let answer = fields["answer"] { return settle(id, .success(answer)) }
            if let failure = fields["failure"] {
                guard let failure = try? failure.decode(Failure.self) else { return end(Self.nonsense) }
                return settle(id, .failure(fields["denied"] == true ? failure.denied : failure))
            }
            if fields["cancel"] == true { return withdrawn(id) }
        }
        if let item = fields["news"] {
            if news == nil || unheard.offer(item) { return }
            let words = "\(mostNews) news wait already"
            return end(Failure(.unavailable, words), says: words)
        }
        if fields["alive"] != true { end(Self.nonsense) }
    }

    private func hear() async {
        guard let news else { return }
        for await item in unheard {
            // What the queue still holds belongs to a link that is over.
            if state.withLock({ $0.end != nil }) { return }
            do { try await news(item) } catch { return end(Failure(error)) }
        }
    }

    // MARK: Questions of this side

    func ask(_ question: JSON, within: Duration) async throws(Failure) -> JSON {
        let settled = Once<Answer>()
        let id = state.withLock { state -> Int64? in
            guard state.end == nil else { return nil }
            state.lastID += 1
            state.asked[state.lastID] = settled
            return state.lastID
        }
        guard let id else { throw closed() }
        let outgoing: Outgoing
        do {
            outgoing = Outgoing(try Self.text(["id": .integer(id), "ask": question]))
            try await enqueue(outgoing, within: within)
        } catch {
            state.withLock { _ = $0.asked.removeValue(forKey: id) }
            throw error
        }
        return try await withTaskCancellationHandler {
            await settled.wait()
        } onCancel: {
            giveUp(id, outgoing)
        }.get()
    }

    private func giveUp(_ id: Int64, _ outgoing: Outgoing) {
        guard let settled = state.withLock({ $0.asked.removeValue(forKey: id) }) else { return }
        settled.settle(.failure(Failure(.cancelled, "the caller went away")))
        // One that never went out needs no withdrawal.
        if !outgoing.take() { post(["id": .integer(id), "cancel": true]) }
    }

    /// One that nobody waits for any more is dropped.
    private func settle(_ id: Int64, _ answer: Answer) {
        state.withLock { $0.asked.removeValue(forKey: id) }?.settle(answer)
    }

    // MARK: Questions of the other side

    private func work(on question: JSON, _ id: Int64) {
        guard let answer else { return refuse(id, Failure(.refused, "it answers no questions")) }
        let isNew = state.withLock { state -> Bool? in
            if state.answering[id] != nil || state.answers[id] != nil { return nil }
            guard state.running < mostQuestions else { return false }
            state.running += 1
            state.answering[id] = .some(nil)
            return true
        }
        guard let isNew else { return end(Self.nonsense) }
        guard isNew else {
            return refuse(id, Failure(.unavailable, "it is busy with \(mostQuestions) other questions"))
        }
        let task = spawn { [self] in
            let message: JSON
            do {
                let found = try await answer(question)
                message = ["id": .integer(id), "answer": found]
                _ = try Self.text(message)
            } catch {
                return await finish(id, Self.refusal(id, Failure(error)))
            }
            await finish(id, message)
        }
        state.withLock { state in
            // It can be done by now.
            if state.answering[id] != nil { state.answering[id] = .some(task) }
        }
        if state.withLock({ $0.end != nil }) { task.cancel() }
    }

    private func finish(_ id: Int64, _ message: JSON) async {
        if let text = try? Self.text(message) {
            let outgoing = Outgoing(text, answers: id)
            let isWanted = state.withLock { state in
                guard state.answering.removeValue(forKey: id) != nil else { return false }
                state.answers[id] = outgoing
                return true
            }
            if isWanted { await mustSend(outgoing) }
        }
        // Only now, so that a side that takes no answers is not worked for without end.
        state.withLock { $0.running -= 1 }
    }

    private func withdrawn(_ id: Int64) {
        let (task, answer) = state.withLock {
            ($0.answering.removeValue(forKey: id), $0.answers.removeValue(forKey: id))
        }
        task??.cancel()
        _ = answer?.take()
    }

    /// A peer that asks without end and takes no answer must not fill the memory with them.
    private func refuse(_ id: Int64, _ failure: Failure) {
        let isTooMany = state.withLock { state in
            state.refusals += 1
            return state.refusals > mostQuestions
        }
        guard !isTooMany, let text = try? Self.text(Self.refusal(id, failure)),
            unsent.offer(Outgoing(text, isRefusal: true))
        else { return lost("it asks and does not take the answers") }
    }

    private static func refusal(_ id: Int64, _ failure: Failure) -> JSON {
        var message: [String: JSON] = ["id": .integer(id), "failure": (try? JSON(failure)) ?? .null]
        if failure.isDenied { message["denied"] = true }
        return .object(message)
    }
}
