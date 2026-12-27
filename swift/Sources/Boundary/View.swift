import Foundation
import Synchronization

/// What a person sees of something that takes time or can fail. Switch over it without a `default`.
///
/// The standard calls it a view. SwiftUI has that name already.
///
/// Its JSON is the same in every implementation of the standard, so an app can show what a service sent.
public enum Shown<Value> {
    /// It is turned off or not supported here, and the code says how to turn it on.
    case off(Code)
    /// It is on its way, and counts as failed after this moment.
    case loading(until: Date)
    case ready(Value)
    /// The last value, and why it is not newer.
    case stale(Value, Failure)
    /// There is nothing to show, and this is what went wrong.
    case failed(Failure)

    /// The value, when there is one to show.
    public var value: Value? {
        switch self {
        case .ready(let value), .stale(let value, _): value
        case .off, .loading, .failed: nil
        }
    }

    /// It is turned on, with this long to load.
    public mutating func turnOn(until: Date) {
        if case .off = self { self = .loading(until: until) } else { load(until: until) }
    }

    /// It is turned off, and this code of the app says why.
    public mutating func turnOff(_ code: some FailureCode) { self = .off(Code(code)) }

    /// Someone asks for the value. What is shown already stays, and so does an earlier end.
    public mutating func load(until: Date) {
        if case .failed = self { self = .loading(until: until) }
    }

    /// The answer arrives. A failure keeps the last value, unless it says that the person may not see it any more.
    public mutating func settle(_ answer: Result<Value, Failure>) {
        switch (self, answer) {
        case (.off, _): break
        case (_, .success(let value)): self = .ready(value)
        case (_, .failure(let failure)) where failure.about == .denied: self = .failed(failure)
        case (.ready(let value), .failure(let failure)), (.stale(let value, _), .failure(let failure)):
            self = .stale(value, failure)
        case (.loading, .failure(let failure)), (.failed, .failure(let failure)):
            self = .failed(failure)
        }
    }

    /// Time passes. Loading that took too long becomes a failure.
    public mutating func pass(to now: Date) {
        if case .loading(let until) = self, now >= until { self = .failed(Failure(.timeout, "no answer in time")) }
    }
}

extension Shown: Equatable where Value: Equatable {}
extension Shown: Sendable where Value: Sendable {}

private enum ShownKeys: CodingKey {
    case state, failure, until, value
}

private enum ShownState: String, Codable {
    case off, loading, ready, stale, failed
}

extension Shown: Encodable where Value: Encodable {
    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: ShownKeys.self)
        switch self {
        case .off(let code):
            try fields.encode(ShownState.off, forKey: .state)
            try code.encode(beside: encoder)
        case .loading(let until):
            try fields.encode(ShownState.loading, forKey: .state)
            try fields.encode(Int64((until.timeIntervalSince1970 * 1000).rounded()), forKey: .until)
        case .ready(let value):
            try fields.encode(ShownState.ready, forKey: .state)
            try fields.encode(value, forKey: .value)
        case .stale(let value, let failure):
            try fields.encode(ShownState.stale, forKey: .state)
            try fields.encode(value, forKey: .value)
            try fields.encode(failure, forKey: .failure)
        case .failed(let failure):
            try fields.encode(ShownState.failed, forKey: .state)
            try fields.encode(failure, forKey: .failure)
        }
    }
}

extension Shown: Decodable where Value: Decodable {
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: ShownKeys.self)
        self =
            switch try fields.decode(ShownState.self, forKey: .state) {
            case .off: .off(try Self.code(decoder))
            case .loading:
                .loading(
                    until: Date(timeIntervalSince1970: Double(try fields.decode(Int64.self, forKey: .until)) / 1000))
            case .ready: .ready(try fields.decode(Value.self, forKey: .value))
            case .stale:
                .stale(
                    try fields.decode(Value.self, forKey: .value),
                    try fields.decode(Failure.self, forKey: .failure))
            case .failed: .failed(try fields.decode(Failure.self, forKey: .failure))
            }
    }

    private static func code(_ decoder: any Decoder) throws -> Code {
        if let code = try Code.beside(decoder) { return code }
        throw DecodingError.dataCorrupted(
            .init(codingPath: decoder.codingPath, debugDescription: "what is off has no code"))
    }
}

/// A value with its number. The number means nothing but "another one".
public struct Numbered<Value> {
    /// What to ask with next time.
    public let number: UInt64
    /// The newest value.
    public let value: Value
}

extension Numbered: Sendable where Value: Sendable {}
extension Numbered: Equatable where Value: Equatable {}
extension Numbered: Encodable where Value: Encodable {}
extension Numbered: Decodable where Value: Decodable {}

/// A value that changes, for a window or a client in another program to follow.
///
/// A follower asks with the number it has seen last, again and again, and never misses what is true now.
public final class Latest<Value: Equatable & Sendable>: Sendable {
    private struct State {
        var now: Numbered<Value>
        var next = Once<Void>()
    }

    private let state: Mutex<State>

    /// Begins with this value, at a random number.
    public init(_ value: Value) {
        // JavaScript counts exactly up to 53 bits, and this leaves room to count on.
        state = Mutex(State(now: Numbered(number: .random(in: 0..<1 << 52), value: value)))
    }

    public var value: Value { state.withLock { $0.now.value } }

    /// Changes the value. An equal one is no news.
    public func set(_ value: Value) { update { $0 = value } }

    /// Changes the value to what `change` makes of it, so that of two changes at once none is lost.
    public func update(_ change: (inout Value) -> Void) {
        let waited = state.withLock { state -> Once<Void>? in
            var value = state.now.value
            change(&value)
            guard state.now.value != value else { return nil }
            state.now = Numbered(number: state.now.number + 1, value: value)
            defer { state.next = Once() }
            return state.next
        }
        waited?.settle(())
    }

    /// The newest value: at once when it is not the one that was `seen`, and otherwise when it changes, after this long, or when the task of the caller is cancelled.
    public func after(_ seen: UInt64?, within: Duration) async -> Numbered<Value> {
        let (now, next) = state.withLock { ($0.now, $0.next) }
        guard now.number == seen else { return now }
        _ = await next.wait(within: within)
        return state.withLock { $0.now }
    }
}
