import Foundation
import Testing

@testable import Boundary

struct ViewCase: Checked {
    static let known: Set = ["start", "events", "expect"]
    static let parts: [String: any Checked.Type] = ["start": State.self, "events": Event.self, "expect": State.self]
    let start: State
    let events: [Event]
    let expect: State

    struct State: Checked {
        static let known: Set = ["state", "until", "value", "failure", "code", "with"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let state: String
        let until: Int?
        let value: Int?
        let failure: ExpectedFailure?
        let code: String?
        let with: [String: JSON]?

        func made() throws -> Shown<Int> {
            switch state {
            case "off": .off(Code(try #require(code), with ?? [:]))
            case "loading": .loading(until: moment(try #require(until)))
            case "ready": .ready(try #require(value))
            case "stale": .stale(try #require(value), try #require(failure).made)
            case "failed": .failed(try #require(failure).made)
            default: throw UnknownField(name: state)
            }
        }
    }

    struct Event: Checked {
        static let known: Set = ["load", "on", "value", "failure", "at", "off"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self, "off": Off.self]
        let load: Int?
        let on: Int?
        let value: Int?
        let failure: ExpectedFailure?
        let at: Int?
        let off: Off?
    }

    struct Off: Checked {
        static let known: Set = ["code", "with"]
        let code: String
        let with: [String: JSON]?
    }
}

/// What the app of the view cases turns things off with.
private enum Why: FailureCode {
    case turnedOff
    case tooOld(version: Int)

    enum CodingKeys: String, CodingKey {
        case turnedOff = "turned_off"
        case tooOld = "too_old"
    }
}

private func moment(_ time: Int) -> Date { Date(timeIntervalSince1970: Double(time) / 1000) }

@Test(arguments: try cases("view", "view", ViewCase.self))
func view(_ one: Case<ViewCase>) throws {
    var shown = try one.fields.start.made()
    for event in one.fields.events {
        if let time = event.load { shown.load(until: moment(time)) }
        if let time = event.on { shown.turnOn(until: moment(time)) }
        if let value = event.value { shown.settle(.success(value)) }
        if let failure = event.failure { shown.settle(.failure(failure.made)) }
        if let time = event.at { shown.pass(to: moment(time)) }
        if let off = event.off { shown.turnOff(try #require(Code(off.code, off.with ?? [:]).read(as: Why.self))) }
    }
    // Another program shows the same.
    #expect(try JSON(shown).decode(Shown<Int>.self) == shown)
    let expected = one.fields.expect
    switch (shown, try expected.made()) {
    case (.stale(let value, let failure), .stale(let wanted, _)):
        #expect(value == wanted)
        expect(failure, expected.failure)
    case (.failed(let failure), .failed): expect(failure, expected.failure)
    case (let shown, let wanted): #expect(shown == wanted)
    }
}

@Test func `a view reads the same in every language`() throws {
    for (shown, json) in [
        (Shown<Int>.off(Code(Why.tooOld(version: 14))), #"{"state":"off","code":"too_old","with":{"version":14}}"#),
        (.off(Code(Why.turnedOff)), #"{"state":"off","code":"turned_off"}"#),
        (
            .stale(1, Failure(.timeout, "a")),
            #"{"state":"stale","value":1,"failure":{"kind":"timeout","peer":"","reason":"a","attempts":0}}"#
        ),
        (
            .failed(Failure(.refused, "a", about: .denied)),
            #"{"state":"failed","failure":{"kind":"refused","peer":"","reason":"a","attempts":0,"about":"denied"}}"#
        ),
    ] {
        #expect(try JSON(shown) == JSON(reading: Data(json.utf8)))
        #expect(try JSONDecoder().decode(Shown<Int>.self, from: Data(json.utf8)) == shown)
    }
    #expect(throws: DecodingError.self) {
        try JSONDecoder().decode(Shown<Int>.self, from: Data(#"{"state":"off"}"#.utf8))
    }
}

struct LatestCase: Checked {
    static let known: Set = ["sets", "seen", "at", "within", "expect"]
    static let parts: [String: any Checked.Type] = ["sets": Change.self, "expect": Expect.self]
    let sets: [Change]
    let seen: String
    let at: Int
    let within: Int
    let expect: Expect

    struct Change: Checked {
        static let known: Set = ["at", "value"]
        let at: Int
        let value: String
    }

    struct Expect: Checked {
        static let known: Set = ["value", "another", "took"]
        let value: String
        let another: Bool
        let took: [Int]
    }
}

@Test(arguments: try cases("view", "latest", LatestCase.self))
func latest(_ one: Case<LatestCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let (latest, earlier) = (Latest("a"), Latest("a"))
        let seen: UInt64? =
            switch given.seen {
            case "nothing": nil
            case "a": await latest.after(nil, within: .zero).number
            case "earlier start": await earlier.after(nil, within: .zero).number
            default: throw UnknownField(name: given.seen)
            }
        async let changes: Void = {
            for change in given.sets {
                try await simulation.sleep(until: .milliseconds(change.at))
                latest.set(change.value)
            }
        }()
        try await simulation.sleep(until: .milliseconds(given.at))
        let answer = await latest.after(seen, within: .milliseconds(given.within))
        expect(simulation.now - .milliseconds(given.at), given.expect.took)
        #expect(answer.value == given.expect.value)
        #expect((answer.number != seen) == given.expect.another)
        try await changes
    }
}
