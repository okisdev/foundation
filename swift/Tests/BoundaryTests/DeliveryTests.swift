import Foundation
import Synchronization
import Testing

@testable import Boundary

struct OutboxCase: Checked {
    static let known: Set = ["stored", "room", "within", "lasts", "peer", "do", "expect"]
    static let parts: [String: any Checked.Type] = ["stored": Item.self, "do": Action.self, "expect": Expect.self]
    let stored: [Item]
    let room: Int
    let within: Int
    let lasts: Int
    let peer: [String: [Step]]
    let `do`: [Action]
    let expect: Expect

    struct Item: Checked {
        static let known: Set = ["id", "since", "at", "tries", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let id: String
        let since: Int64?
        let at: Int64?
        let tries: Int?
        let failure: ExpectedFailure?
    }

    struct Step: Checked {
        static let known: Set = ["after", "arrives", "unavailable", "refused", "retryAfter", "hang", "dies"]
        let after: Int?
        let arrives: Bool?
        let unavailable: String?
        let refused: String?
        let retryAfter: Int?
        let hang: Bool?
        let dies: Bool?
    }

    struct Action: Checked {
        static let known: Set = ["at", "add", "pass", "once", "again", "remove"]
        let at: Int
        let add: String?
        let pass: Bool?
        let once: Bool?
        let again: String?
        let remove: String?
    }

    struct Expect: Checked {
        static let known: Set = ["sent", "waiting", "lost", "next", "failure"]
        static let parts: [String: any Checked.Type] = [
            "waiting": Waiting.self, "lost": Lost.self, "failure": ExpectedFailure.self,
        ]
        let sent: [String]
        let waiting: [Waiting]
        let lost: [Lost]
        /// Left out and `null` are told apart by whether there was a pass.
        let next: [Int]?
        let failure: ExpectedFailure?
    }

    struct Waiting: Checked {
        static let known: Set = ["id", "tries", "due"]
        let id: String
        let tries: Int
        let due: [Int64]
    }

    struct Lost: Checked, Equatable {
        static let known: Set = ["id", "kind"]
        let id: String
        let kind: Failure.Kind
    }
}

struct Letter: Stored {
    static let version = 1
    var words = ""
}

/// A place in memory, for more than one program.
final class SharedSlot: Slot {
    let name = "outbox"
    private let data = Mutex(Data?.none)

    func read() throws -> Data? { data.withLock { $0 } }
    func write(_ data: Data) throws { self.data.withLock { $0 = data } }
    func setAside() throws -> String { throw Failure(.broken, "a case stores nothing else") }
}

/// The place as one program sees it, which changes nothing any more once that has died.
private final class MortalSlot: Slot {
    let slot: SharedSlot
    let died = Once<Void>()
    var name: String { slot.name }

    init(_ slot: SharedSlot) { self.slot = slot }

    func read() throws -> Data? { try slot.read() }
    func write(_ data: Data) throws {
        guard died.value == nil else { throw Failure(.broken, "this program is dead") }
        try slot.write(data)
    }
    func setAside() throws -> String { try slot.setAside() }
}

@Test(arguments: try cases("delivery", "outbox", OutboxCase.self))
func outbox(_ one: Case<OutboxCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let slot = SharedSlot()
        let outbox = try Outbox<Letter>(slot, room: given.room)
        for item in given.stored {
            try outbox.add(Letter(), id: item.id)
            var parcel = Parcel(Letter(), id: item.id)
            (parcel.since, parcel.due, parcel.tries) = (item.since ?? 0, item.at ?? 0, item.tries ?? 0)
            parcel.failure = item.failure.map { Failure($0.kind, $0.reason ?? "") }
            parcel.isLost = item.failure != nil
            #expect(try outbox.save(parcel, ifTries: 0))
        }
        let sent = Shared<[String]>([])
        let next = Shared(Duration?.none)

        @concurrent @Sendable func pass() async throws {
            // Another program, with its own memory of the place.
            let place = MortalSlot(slot)
            let mine = try Outbox<Letter>(place, room: given.room)
            let over = Once<Failure?>()
            place.died.then { over.settle(nil) }
            let task = Task(executorPreference: simulation) {
                let left = try await deliver(
                    mine, to: "peer", within: .milliseconds(given.within), lasts: .milliseconds(given.lasts)
                ) { parcel in
                    let steps = try #require(given.peer[parcel.id])
                    let number = sent.withLock { sent in
                        sent.append(parcel.id)
                        return sent.count { $0 == parcel.id }
                    }
                    let step = steps[min(number, steps.count) - 1]
                    try await Time.sleep(.milliseconds(step.after ?? 0))
                    if step.hang == true { try await Time.sleep(.seconds(86_400)) }
                    if step.dies == true {
                        place.died.settle(())
                        try await Time.sleep(.seconds(86_400))
                    }
                    if let reason = step.unavailable {
                        throw Failure(.unavailable, reason, retryAfter: step.retryAfter.map { .milliseconds($0) })
                    }
                    if let reason = step.refused { throw Failure(.refused, reason) }
                    try #require(step.arrives == true)
                }
                if place.died.value == nil { next.withLock { $0 = left } }
            }
            Task(executorPreference: simulation) {
                let failure = await outcome { try await task.value }.failure
                over.settle(failure)
            }
            #expect(await over.wait() == nil)
        }

        var refused: Failure?
        for action in given.do {
            try await simulation.sleep(until: .milliseconds(action.at))
            if let id = action.add { refused = await outcome { try outbox.add(Letter(), id: id) }.failure }
            if let id = action.again { try outbox.again(id) }
            if let id = action.remove { try outbox.remove(id) }
            if action.pass == true { try await pass() }
            if action.once == true {
                async let one: Void = pass()
                async let other: Void = pass()
                _ = try await (one, other)
            }
        }
        #expect(sent.withLock { $0 } == given.expect.sent)
        let end = try Outbox<Letter>(slot, room: given.room)
        #expect(end.waiting.map(\.id) == given.expect.waiting.map(\.id))
        for (parcel, expected) in zip(end.waiting, given.expect.waiting) {
            #expect(parcel.tries == expected.tries)
            #expect((expected.due[0]...expected.due[1]).contains(parcel.due), "\(parcel.due)")
        }
        #expect(end.lost.map { .init(id: $0.id, kind: $0.failure?.kind ?? .broken) } == given.expect.lost)
        if let expected = given.expect.next {
            expect(try #require(next.withLock { $0 }), expected)
        } else {
            #expect(next.withLock { $0 } == nil)
        }
        expect(refused, given.expect.failure)
    }
}

/// The database of an app, where each change goes through at once.
private actor Table: Shelf {
    nonisolated let name = "table"
    var parcels: [Parcel<Letter>] = []
    let isStuck: Bool

    init(isStuck: Bool = false) { self.isStuck = isStuck }

    func insert(_ parcel: Parcel<Letter>) { parcels.append(parcel) }
    func next() -> Parcel<Letter>? { parcels.filter { !$0.isLost }.min { $0.due < $1.due } }
    func save(_ parcel: Parcel<Letter>, ifTries tries: Int) -> Bool {
        guard !isStuck, let index = parcels.firstIndex(where: { $0.id == parcel.id && $0.tries == tries }) else {
            return false
        }
        parcels[index] = parcel
        return true
    }
    func remove(_ id: String, ifTries tries: Int) { parcels.removeAll { $0.id == id && $0.tries == tries } }
}

@Test func `many programs send each parcel of a database once`() async throws {
    try await Simulation.run { simulation in
        let table = Table()
        let sent = Shared<[String]>([])
        for number in 0..<20 { await table.insert(Parcel(Letter(), id: "\(number)")) }
        await withTaskGroup { group in
            for _ in 0..<5 {
                group.addTask {
                    _ = await outcome {
                        try await deliver(table, to: "peer", within: .seconds(1), lasts: .seconds(60)) { parcel in
                            sent.withLock { $0.append(parcel.id) }
                            try await Time.sleep(.milliseconds(10))
                        }
                    }
                }
            }
        }
        #expect(sent.withLock { $0.count } == 20)
        #expect(await table.parcels.isEmpty)
    }
}

@Test func `a place that never takes a change is a failure and not an endless pass`() async throws {
    let table = Table(isStuck: true)
    await table.insert(Parcel(Letter()))
    let failure = await outcome {
        try await deliver(table, to: "peer", within: .seconds(1), lasts: .seconds(60)) { _ in }
    }.failure
    #expect(failure?.kind == .broken)
    #expect(failure?.peer == "table")
}

struct Older: Stored {
    static let version = 2
    var text: String
    static func step(from _: Int, _ data: Any) throws -> Any { ["text": (data as? [String: Any])?["words"] ?? ""] }
}

@Test func `a pass that is cancelled leaves the parcel as it was`() async throws {
    try await Simulation.run { simulation in
        let table = Table()
        var parcel = Parcel(Letter(), id: "a")
        (parcel.tries, parcel.failure) = (2, Failure(.unavailable, "no route"))
        await table.insert(parcel)
        let task = Task(executorPreference: simulation) {
            // Its time is over, so a try that fails would give it up.
            try await deliver(table, to: "peer", within: .seconds(9), lasts: .zero) { _ in
                try await Time.sleep(.seconds(5))
            }
        }
        try await simulation.sleep(.seconds(1))
        task.cancel()
        #expect(await outcome { try await task.value }.failure?.kind == .cancelled)
        #expect(await table.parcels == [parcel])
    }
}

@Test func `a peer that names a year is waited for a day`() async throws {
    try await Simulation.run { _ in
        let table = Table()
        await table.insert(Parcel(Letter()))
        let next = try await deliver(table, to: "peer", within: .seconds(1), lasts: .seconds(86_400 * 900)) { _ in
            throw Failure(.unavailable, "slow down", retryAfter: .seconds(86_400 * 365))
        }
        #expect(next == .seconds(86_400))
        let pace = Pace()
        for _ in 0..<2 {
            _ = await outcome {
                try await call("peer", within: .seconds(1), pace: pace) { _ in
                    throw Failure(.unavailable, "slow down", retryAfter: .seconds(86_400 * 365))
                }
            }
        }
        #expect(try await call("peer", within: .seconds(86_401), pace: pace) { _ in 7 } == 7)
    }
}

@Test(arguments: [Duration.seconds(-86_400 * 30), .seconds(-3600), .seconds(86_400 * 30)])
func `a clock that is set during a pass makes nothing go in circles`(_ shift: Duration) async throws {
    try await Simulation.run { simulation in
        simulation.shift(.seconds(86_400 * 365))
        let table = Table()
        let tried = Counter()
        for id in ["a", "b"] { await table.insert(Parcel(Letter(), id: id)) }
        let next = try await deliver(table, to: "peer", within: .seconds(1), lasts: .seconds(Int64.max)) { _ in
            if tried.add(1) == 1 { simulation.shift(shift) }
            throw Failure(.unavailable, "no route", retryAfter: .seconds(Int64.max / 2))
        }
        #expect(tried.value <= 4)
        #expect(try #require(next) <= .seconds(86_401))
    }
}

@Test func `a parcel that somebody else has tried is left to them`() throws {
    let outbox = try Outbox<Letter>(SharedSlot(), room: 9)
    try outbox.add(Letter(), id: "a")
    var mine = try #require(outbox.waiting.first)
    let before = mine
    mine.tries = 1
    #expect(try outbox.save(mine, ifTries: 0))
    #expect(try !outbox.save(before, ifTries: 0))
    try outbox.remove("a", ifTries: 0)
    #expect(outbox.waiting == [mine])
}

@Test func `a parcel is given up once`() throws {
    let outbox = try Outbox<Letter>(SharedSlot(), room: 9)
    try outbox.add(Letter(), id: "a")
    var lost = try #require(outbox.waiting.first)
    lost.isLost = true
    #expect(try outbox.save(lost, ifTries: 0))
    #expect(try !outbox.save(lost, ifTries: 0))
}

/// Notes when somebody changes it on the thread that draws.
private final class WatchedSlot: Slot {
    let name = "watched"
    let onMain = Counter()
    private let data = Mutex(Data?.none)

    func read() -> Data? { data.withLock { $0 } }
    func write(_ data: Data) {
        if pthread_main_np() == 1 { onMain.add(1) }
        self.data.withLock { $0 = data }
    }
    func setAside() -> String { name }
}

@Test @MainActor func `a pass from the main actor does not wait for the disk there`() async throws {
    let slot = WatchedSlot()
    let outbox = try Outbox<Letter>(slot, room: 9)
    try outbox.add(Letter())
    // That one the app asked for itself.
    #expect(slot.onMain.value == 1)
    try await deliver(outbox, to: "peer", within: .seconds(60), lasts: .seconds(60)) { _ in }
    #expect(outbox.waiting.isEmpty)
    #expect(slot.onMain.value == 1)
}

@Test func `what waits comes along when its type changes`() throws {
    let slot = SharedSlot()
    try Outbox<Letter>(slot, room: 9).add(Letter(words: "hello"), id: "a")
    #expect(try Outbox<Older>(slot, room: 9).waiting.map(\.item) == [Older(text: "hello")])
}

struct PeriodsCase: Checked {
    static let known: Set = ["done", "now", "every", "offset", "most", "expect"]
    let done: Int?
    let now: Int
    let every: Int
    let offset: Int
    let most: Int
    let expect: [Int]
}

@Test(arguments: try cases("delivery", "periods", PeriodsCase.self))
func periodsDue(_ one: Case<PeriodsCase>) {
    let given = one.fields
    func date(_ time: Int) -> Date { Date(timeIntervalSince1970: Double(time) / 1000) }
    let due = periods(
        done: given.done.map(date), now: date(given.now), every: .milliseconds(given.every),
        offset: .milliseconds(given.offset), most: given.most)
    #expect(due == given.expect.map(date))
}
