import Foundation
import Synchronization
import os

/// How many records can wait to be written.
private let mostWaiting = 1000

/// What happened, for someone who was not there.
///
/// ```swift
/// Log.info("import", "the folder was read", with: ["files": .number(files.count)], private: ["folder": .text(url.path)])
/// ```
///
/// Work, deliveries, and stored values record their failures by themselves, so an app records what else it wants to know. A secret, such as a password or a token, is no value of a record at all.
///
/// Recording never waits. Until ``to(_:)`` says something else, records go to the unified log of the system.
public enum Log {
    /// The book of the process. A test puts one of its own in its place.
    @TaskLocal static var book = Logbook(ticker: Real())

    /// Something changed.
    ///
    /// - Parameters:
    ///   - part: The part of the program, by the name it has there.
    ///   - says: What happened, in words that never change. Whatever differs from one time to the next is a value.
    ///   - values: Those that say nothing about a person: counts, times, versions.
    ///   - others: Every other value: paths, names, addresses. They stay on this machine.
    public static func info(
        _ part: String, _ says: StaticString, with values: [String: Record.Value] = [:],
        private others: [String: Record.Value] = [:], failure: Failure? = nil
    ) {
        book.add(Record(.info, part, says, with: values, private: others, failure: failure))
    }

    /// Something went wrong that can pass by itself. The parameters are those of ``info(_:_:with:private:failure:)``.
    public static func warning(
        _ part: String, _ says: StaticString, with values: [String: Record.Value] = [:],
        private others: [String: Record.Value] = [:], failure: Failure? = nil
    ) {
        book.add(Record(.warning, part, says, with: values, private: others, failure: failure))
    }

    /// Something that somebody has to repair. The parameters are those of ``info(_:_:with:private:failure:)``.
    public static func error(
        _ part: String, _ says: StaticString, with values: [String: Record.Value] = [:],
        private others: [String: Record.Value] = [:], failure: Failure? = nil
    ) {
        book.add(Record(.error, part, says, with: values, private: others, failure: failure))
    }

    /// Sends every record of this process there from now on, such as to a ``FileLog``. Say it once, before anything else starts.
    public static func to(_ place: some LogPlace) { book.place = place }

    /// Waits this long for everything recorded so far to be written, and returns whether it was. Call it before the program ends.
    @discardableResult
    public static func flush(within: Duration) async -> Bool { await book.flush(within: within) }
}

/// Where records go.
public protocol LogPlace: Sendable {
    /// Writes one record. They come one after another, and one that fails is counted as lost.
    func write(_ record: Record) async throws
}

/// One line of a log. Its JSON is the same in every implementation of the standard.
public struct Record: Equatable, Sendable {
    public enum Level: String, Codable, Sendable {
        /// Something changed.
        case info
        /// It can pass by itself.
        case warning
        /// Somebody has to repair it.
        case error
    }

    /// A text or a number.
    public struct Value: Equatable, Sendable {
        let json: JSON

        public static func text(_ text: String) -> Value { Value(json: .string(text)) }
        public static func number(_ number: Int) -> Value { Value(json: .integer(Int64(number))) }
        /// One that JSON does not know, such as infinity, is written as a text.
        public static func number(_ number: Double) -> Value {
            Value(json: number.isFinite ? .number(number) : .string("\(number)"))
        }
    }

    /// In milliseconds since 1970.
    public let at: Int64
    public let level: Level
    /// The part of the program.
    public let from: String
    public let says: String
    /// Values that say nothing about a person.
    public let with: [String: Value]
    /// Every other value.
    public let `private`: [String: Value]
    public let failure: Failure?

    init(
        _ level: Level, _ part: String, _ says: StaticString, with values: [String: Value] = [:],
        private others: [String: Value] = [:], failure: Failure? = nil
    ) {
        at = Time.date
        self.level = level
        from = part
        self.says = "\(says)"
        with = values
        `private` = others
        self.failure = failure
    }

    /// What others may get, such as in a report that a person sends: no private value, and of a failure neither the words nor the names.
    public var shared: JSON {
        var fields: [String: JSON] = [
            "at": .integer(at), "level": .string(level.rawValue), "from": .string(from), "says": .string(says),
        ]
        if !with.isEmpty { fields["with"] = .object(with.mapValues(\.json)) }
        if let failure { fields["failure"] = Self.shared(failure) }
        return .object(fields)
    }

    fileprivate static func shared(_ failure: Failure) -> JSON {
        var fields: [String: JSON] = [
            "kind": .string(failure.kind.rawValue), "attempts": .integer(Int64(failure.attempts)),
        ]
        fields["about"] = failure.about.map { .string($0.rawValue) }
        fields["code"] = failure.code.map { .string($0.name) }
        fields["id"] = failure.id.map { .string($0) }
        return .object(fields)
    }
}

extension Record: Codable {
    private enum Keys: String, CodingKey {
        case at, level, from, says, with, others = "private", failure
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        at = try fields.decode(Int64.self, forKey: .at)
        level = try fields.decode(Level.self, forKey: .level)
        from = try fields.decode(String.self, forKey: .from)
        says = try fields.decode(String.self, forKey: .says)
        with = try fields.decodeIfPresent([String: Value].self, forKey: .with) ?? [:]
        `private` = try fields.decodeIfPresent([String: Value].self, forKey: .others) ?? [:]
        failure = try fields.decodeIfPresent(Failure.self, forKey: .failure)
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: Keys.self)
        try fields.encode(at, forKey: .at)
        try fields.encode(level, forKey: .level)
        try fields.encode(from, forKey: .from)
        try fields.encode(says, forKey: .says)
        if !with.isEmpty { try fields.encode(with, forKey: .with) }
        if !`private`.isEmpty { try fields.encode(`private`, forKey: .others) }
        try fields.encodeIfPresent(failure, forKey: .failure)
    }
}

extension Record.Value: Codable {
    public init(from decoder: any Decoder) throws {
        let json = try JSON(from: decoder)
        switch json {
        case .string, .integer, .number: self.json = json
        case .null, .bool, .array, .object:
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "it is neither a text nor a number"))
        }
    }

    public func encode(to encoder: any Encoder) throws { try json.encode(to: encoder) }
}

extension Record.Value: ExpressibleByStringInterpolation, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral {
    public init(stringLiteral value: String) { self = .text(value) }
    public init(integerLiteral value: Int) { self = .number(value) }
    public init(floatLiteral value: Double) { self = .number(value) }
}

/// Takes records without waiting, and hands them to the place one after another.
final class Logbook: Sendable {
    private struct State {
        /// Nothing is the log of the system, which takes a record without waiting.
        var place: (any LogPlace)?
        var waiting: [Record] = []
        /// Somebody empties the line.
        var isWriting = false
        /// One record has left the line and is not written yet.
        var isUnderWay = false
        /// Dropped, and not reported yet.
        var lost = 0
        var idle = Once<Void>()
    }

    private let state: Mutex<State>
    /// Whoever records can have a clock that ends before the book does.
    private let ticker: any Ticker

    init(_ place: (any LogPlace)? = nil, ticker: any Ticker = Time.ticker) {
        state = Mutex(State(place: place))
        self.ticker = ticker
    }

    var place: (any LogPlace)? {
        get { state.withLock { $0.place } }
        set { state.withLock { $0.place = newValue } }
    }

    func add(_ record: Record) {
        // What somebody asked for is no failure to look into.
        if record.failure?.kind == .cancelled { return }
        let (isInstant, begins) = state.withLock { state -> (Bool, Bool) in
            if state.place == nil { return (true, false) }
            // The one that is being written waits too.
            guard state.waiting.count + (state.isUnderWay ? 1 : 0) < mostWaiting else {
                state.lost += 1
                return (false, false)
            }
            state.waiting.append(record)
            defer { state.isWriting = true }
            return (false, !state.isWriting)
        }
        if isInstant { system(record) }
        if begins { Time.$ticker.withValue(ticker) { _ = spawn { await self.write() } } }
    }

    /// Writes until nothing waits any more.
    private func write() async {
        var isRefused = false
        while let (record, lost, place) = next(isRefused: isRefused) {
            do {
                if lost > 0 {
                    try await place.write(Record(.warning, "log", "records were lost", with: ["count": .number(lost)]))
                    state.withLock { $0.lost -= lost }
                }
                if let record { try await place.write(record) }
                isRefused = false
            } catch {
                if record != nil { state.withLock { $0.lost += 1 } }
                isRefused = true
            }
        }
    }

    /// The next record, and how many were lost before it. When nothing waits, the loss is reported alone, unless the place just refused something. Then the next record tries again.
    private func next(isRefused: Bool) -> (Record?, lost: Int, any LogPlace)? {
        let (next, idle) = state.withLock { state -> ((Record?, lost: Int, any LogPlace)?, Once<Void>?) in
            if let place = state.place, !state.waiting.isEmpty || (state.lost > 0 && !isRefused) {
                let record = state.waiting.isEmpty ? nil : state.waiting.removeFirst()
                state.isUnderWay = record != nil
                return ((record, state.lost, place), nil)
            }
            (state.isWriting, state.isUnderWay) = (false, false)
            defer { state.idle = Once() }
            return (nil, state.idle)
        }
        idle?.settle(())
        return next
    }

    func flush(within: Duration) async -> Bool {
        let idle = state.withLock { $0.isWriting ? $0.idle : nil }
        guard let idle else { return true }
        return await idle.wait(within: within) != nil
    }
}

/// The unified log. It shows the private part only to whoever has a profile for that on the machine, or a debugger.
private func system(_ record: Record) {
    let from = Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName
    // swiftlint:disable:next boundary_log
    let logger = Logger(subsystem: from, category: record.from)
    let type: OSLogType =
        switch record.level {
        // The system forgets what is only `info`.
        case .info, .warning: .default
        case .error: .error
        }
    let open = line(record.with, record.failure.map(Record.shared))
    let closed = line(record.private, record.failure.map { .string("\($0)") })
    logger.log(level: type, "\(record.says, privacy: .public)\(open, privacy: .public)\(closed, privacy: .private)")
}

private func line(_ values: [String: Record.Value], _ failure: JSON?) -> String {
    var fields = values.mapValues(\.json)
    fields["failure"] = failure
    guard !fields.isEmpty, let bytes = try? JSON.object(fields).bytes() else { return "" }
    return " " + String(decoding: bytes, as: UTF8.self)
}
