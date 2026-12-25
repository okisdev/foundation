import Foundation
import Testing

@testable import Boundary

struct ViewCase: Checked {
    static let known: Set = ["start", "events", "expect", "reasonIncludes"]
    let start: Shown<Int>
    let events: [[String: Scalar]]
    let expect: [String: Scalar]
    let reasonIncludes: String?
}

enum Scalar: Decodable, Equatable, Sendable {
    case number(Int)
    case text(String)

    init(from decoder: any Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let number = try? value.decode(Int.self) {
            self = .number(number)
        } else {
            self = .text(try value.decode(String.self))
        }
    }
}

private func moment(_ time: Int) -> Date { Date(timeIntervalSince1970: Double(time) / 1000) }

@Test(arguments: try cases("view", "view", ViewCase.self))
func view(_ one: Case<ViewCase>) throws {
    var shown = one.fields.start
    for event in one.fields.events {
        let (name, value) = try #require(event.first)
        switch (name, value) {
        case ("load", .number(let time)): shown.load(until: moment(time))
        case ("on", .number(let time)): shown.turnOn(until: moment(time))
        case ("value", .number(let value)): shown.settle(.success(value))
        case ("failure", .text(let reason)): shown.settle(.failure(Failure(.unavailable, reason)))
        case ("denied", .text(let reason)): shown.settle(.failure(Failure(.refused, reason, isDenied: true)))
        case ("at", .number(let time)): shown.pass(to: moment(time))
        case ("off", .text(let reason)): shown.turnOff(reason)
        default: Issue.record("nobody knows the event \(name)")
        }
    }
    var actual = try JSONDecoder().decode([String: Scalar].self, from: JSONEncoder().encode(shown))
    if let part = one.fields.reasonIncludes {
        guard case .text(let reason)? = actual.removeValue(forKey: "reason") else {
            Issue.record("there is no reason")
            return
        }
        #expect(reason.contains(part))
    }
    #expect(actual == one.fields.expect)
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
