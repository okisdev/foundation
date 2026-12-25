import Foundation

/// Lines that come for as long as somebody reads, from ``lines(of:quiet:limit:)``, ``requestLines(_:quiet:limit:accept:redirects:session:)`` or a program. Every loop over them begins anew.
public struct Lines: AsyncSequence, Sendable {
    public typealias Failure = Boundary.Failure

    let feed: @Sendable () -> Feed
    let limit: Int
    /// The lines of the error output of a program are wanted too.
    var errors = false

    public func makeAsyncIterator() -> AsyncIterator { AsyncIterator(following: Following(self)) }

    public struct AsyncIterator: AsyncIteratorProtocol {
        fileprivate let following: Following

        public mutating func next() async throws(Boundary.Failure) -> String? { try await following.next() }

        public mutating func next(
            isolation actor: isolated (any Actor)? = #isolation
        ) async throws(Boundary.Failure) -> String? { try await following.next() }
    }
}

/// The lines of something that arrives in pieces, as they come. Leaving the loop cancels the task that asks for the pieces.
///
/// The sender waits while nobody takes a line, as far as `chunks` lets it. When the pieces end with an error, the lines come first and the ``Failure`` after them, without the line that was cut off. Bytes that are no text are replaced.
///
/// - Parameters:
///   - quiet: The longest silence while somebody waits for a line. With `nil`, only the reader ends it.
///   - limit: The longest line, in bytes.
public func lines<Chunks: AsyncSequence & Sendable>(of chunks: Chunks, quiet: Duration?, limit: Int) -> Lines
where Chunks.Element == Data {
    Lines(feed: { Feed("", quiet: quiet, pieces(of: chunks)) }, limit: limit)
}

/// Hands each piece of the chunks on, until nobody takes them any more.
func pieces<Chunks: AsyncSequence & Sendable>(of chunks: Chunks) -> Feed.Pieces where Chunks.Element == Data {
    { hand in for try await chunk in chunks { guard await hand(chunk) else { return } } }
}

/// What arrives piece by piece for as long as somebody takes it. It ends when nobody holds this any more.
final class Feed: Sendable {
    enum Turn: Sendable {
        case piece(Data)
        /// A piece of the error output of a program.
        case complaint(Data)
        /// Everything that arrived was taken. Something that was cut off has no whole last line.
        case end(Failure?, isWhole: Bool)
    }

    /// Hands on what arrives, piece by piece, until that answers `false`.
    typealias Pieces = @Sendable (_ hand: @Sendable (Data) async -> Bool) async throws -> Void

    private let name: String
    private let quiet: Duration?
    /// One at a time, so that the sender waits when nobody takes them.
    private let turns: Queue<Turn>
    private let begin: @Sendable (Queue<Turn>) throws -> @Sendable () -> Void
    private let stop = Once<@Sendable () -> Void>()

    /// - Parameter begin: Starts something that puts its turns into the queue, and returns what stops it.
    init(
        _ name: String, quiet: Duration?,
        starting begin: @escaping @Sendable (Queue<Turn>) throws -> @Sendable () -> Void
    ) {
        self.name = name
        self.quiet = quiet
        self.begin = begin
        turns = Queue(name, capacity: 1)
    }

    convenience init(_ name: String, quiet: Duration?, _ pieces: @escaping Pieces) {
        self.init(name, quiet: quiet) { turns in
            let task = spawn {
                do {
                    try await pieces { await turns.hand(.piece($0)) }
                    await turns.hand(.end(nil, isWhole: true))
                } catch {
                    await turns.hand(.end(Failure(error), isWhole: false))
                }
            }
            return { task.cancel() }
        }
    }

    deinit { end() }

    func end() {
        turns.close()
        // Nothing starts after this.
        if !stop.settle({}) { stop.value?() }
    }

    func next() async throws -> Turn {
        if stop.value == nil {
            try Task.checkCancellation()
            stop.settle(try begin(turns))
        }
        let taken = if let quiet { try await take(within: quiet) } else { await turns.take() }
        guard let taken else { throw CancellationError() }
        return taken
    }

    /// On its own, because the compiler of Swift 6.3 crashes over it inside of `next`.
    private func take(within quiet: Duration) async throws(Failure) -> Turn? {
        do {
            return try await call(name, within: quiet) { [turns] _ in await turns.take() }
        } catch {
            guard error.kind == .timeout else { throw error }
            throw Failure(.timeout, "it was silent for \(quiet.milliseconds) ms")
        }
    }
}

extension Queue where Item == Feed.Turn {
    /// Returns whether somebody still takes them. Whoever does can stop for as long as they like.
    @discardableResult
    func hand(_ turn: Feed.Turn) async -> Bool {
        (try? await send(turn, within: .seconds(86_400 * 365))) != nil
    }
}

/// One loop over lines.
private final class Following {
    private let feed: Feed
    private let errors: Bool
    private var isOver = false
    private var printed: Partial
    private var complained: Partial
    private var end: Failure??

    init(_ lines: Lines) {
        feed = lines.feed()
        errors = lines.errors
        printed = Partial(limit: lines.limit, of: "line")
        complained = Partial(limit: lines.limit, of: "line")
    }

    deinit { feed.end() }

    func next() async throws(Failure) -> String? {
        if isOver { return nil }
        do {
            if let line = try await advance() { return line }
            isOver = true
            feed.end()
            return nil
        } catch {
            isOver = true
            feed.end()
            throw feed.named(error)
        }
    }

    private func advance() async throws -> String? {
        while true {
            if let line = try printed.next() ?? complained.next() { return line }
            if let end {
                if let end { throw end }
                return nil
            }
            switch try await feed.next() {
            case .piece(let chunk): printed.add(chunk)
            case .complaint(let chunk): if errors { complained.add(chunk) }
            case .end(let failure, let isWhole):
                end = .some(failure)
                if isWhole {
                    printed.finish()
                    complained.finish()
                }
            }
        }
    }
}

extension Feed {
    func named(_ error: any Error) -> Failure { Failure(error).by(name) }
}

/// Bytes that are not a whole line yet, and the lines that nobody took yet.
struct Partial {
    private let limit: Int
    /// What a line is here, for the failure of one that is too long.
    private let what: String
    private var ready: [String] = []
    private var taken = 0
    private var kept = Data()
    private var isTooLong = false

    init(limit: Int, of what: String) {
        self.limit = limit
        self.what = what
    }

    mutating func add(_ chunk: Data) {
        var rest = chunk[...]
        while !isTooLong, let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
            keep(rest[..<end])
            rest = rest[(end + 1)...]
            if !isTooLong { hand() }
        }
        if !isTooLong { keep(rest) }
    }

    /// What is left in the end without a line break is a line too.
    mutating func finish() { if !isTooLong, !kept.isEmpty { hand() } }

    mutating func next() throws(Failure) -> String? {
        if taken < ready.count {
            taken += 1
            return ready[taken - 1]
        }
        (ready, taken) = ([], 0)
        if isTooLong { throw Failure(.tooLarge, "the \(what) is larger than \(limit) bytes") }
        return nil
    }

    private mutating func keep(_ part: Data) {
        kept.append(part)
        // One more can be the first half of a line break.
        isTooLong = kept.count - (kept.last == UInt8(ascii: "\r") ? 1 : 0) > limit
    }

    private mutating func hand() {
        if kept.last == UInt8(ascii: "\r") { kept.removeLast() }
        ready.append(String(decoding: kept, as: UTF8.self))
        kept = Data()
    }
}
