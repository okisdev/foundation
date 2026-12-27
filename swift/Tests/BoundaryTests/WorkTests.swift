import Foundation
import Synchronization
import Testing

@testable import Boundary

struct WorkerCase: Checked {
    static let known: Set = [
        "quiet", "restarts", "runs", "missing", "frozen", "stopAt", "stopWithin", "releaseAt", "at", "expect",
    ]
    static let parts: [String: any Checked.Type] = ["runs": Step.self, "missing": Missing.self, "expect": Expect.self]
    let quiet: Int
    let restarts: Int?
    let runs: [Step]
    let missing: [Missing]?
    let frozen: [Int]?
    let stopAt: Int?
    let stopWithin: Int?
    let releaseAt: Int?
    let at: Int
    let expect: Expect

    struct Step: Checked {
        static let known: Set = ["after", "every", "fail", "crash", "silent", "finish", "ignoresStop"]
        let after: Int?
        let every: Int?
        let fail: String?
        let crash: String?
        let silent: Bool?
        let finish: Bool?
        let ignoresStop: Bool?
    }

    struct Missing: Checked {
        static let known: Set = ["from", "to", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let from: Int
        let to: Int?
        let failure: ExpectedFailure
    }

    struct Expect: Checked {
        static let known: Set = ["status", "runs", "ended", "alive"]
        static let parts: [String: any Checked.Type] = ["status": Status.self]
        let status: Status?
        let runs: Int
        let ended: String?
        let alive: Bool?
    }

    struct Status: Checked {
        static let known: Set = ["state", "restarts", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let state: String
        let restarts: Int?
        let failure: ExpectedFailure?
    }
}

private func perform(_ step: WorkerCase.Step, _ run: Worker.Run, _ clock: Simulation) async throws {
    try #require(step.crash == nil, "a trap would end the test too")
    // In a task of its own the sleep does not hear that the run is cancelled.
    @concurrent func pause(_ time: Int) async throws {
        if step.ignoresStop == true {
            await Task(executorPreference: clock) { try? await clock.sleep(.milliseconds(time)) }.value
        } else {
            try await clock.sleep(.milliseconds(time))
        }
    }
    let isEnding = step.fail != nil || step.silent == true || step.finish == true
    let until = step.after ?? 0
    var ran = 0
    while !isEnding || ran < until {
        if ran % (step.every ?? 100) == 0 { run.alive() }
        try await pause(isEnding ? min(until - ran, 100) : 100)
        ran += 100
    }
    if step.silent == true { try await pause(86_400_000) }
    if let reason = step.fail { throw Failure(.unavailable, reason) }
}

@Test(arguments: try cases("work", "worker", WorkerCase.self))
func worker(_ one: Case<WorkerCase>) async throws {
    let given = one.fields
    try await Simulation.run { clock in
        let needs = (given.missing ?? []).map { missing in
            let need = Need()
            if missing.from == 0 { need.isMissing(missing.failure.made) }
            _ = Task(executorPreference: clock) {
                try await clock.sleep(until: .milliseconds(missing.from))
                need.isMissing(missing.failure.made)
                guard let to = missing.to else { return }
                try await clock.sleep(until: .milliseconds(to))
                need.isThere()
            }
            return need
        }
        let (runs, alive) = (Counter(), Counter())
        var worker: Worker? = work(
            "test", quiet: .milliseconds(given.quiet), restarts: given.restarts ?? 5, needs: needs
        ) {
            run in
            let step = given.runs[min(runs.add(1), given.runs.count) - 1]
            alive.add(1)
            defer { alive.add(-1) }
            try await perform(step, run, clock)
        }
        let latest = try #require(worker).latest
        if let time = given.stopAt {
            try await clock.sleep(until: .milliseconds(time))
            let ended = await worker?.stop(within: .milliseconds(try #require(given.stopWithin)))
            #expect(ended == (given.expect.ended == "itself" ? .itself : .forced))
            #expect(alive.value == 0)
        } else if let time = given.releaseAt {
            try await clock.sleep(until: .milliseconds(time))
            worker = nil
        }
        if let frozen = given.frozen {
            try await clock.sleep(until: .milliseconds(frozen[0]))
            clock.freeze(.milliseconds(frozen[1] - frozen[0]))
        }
        try await clock.sleep(until: .milliseconds(given.at))
        if let status = given.expect.status {
            let actual = try JSON(latest.value)
            #expect(actual["state"] == .string(status.state), "\(actual)")
            #expect(actual["restarts"] == status.restarts.map { .integer(Int64($0)) }, "\(actual)")
            expect(try actual["failure"]?.decode(Failure.self), status.failure)
        }
        #expect(runs.value == given.expect.runs)
        if let expected = given.expect.alive { #expect((alive.value > 0) == expected) }
        withExtendedLifetime(worker) {}
    }
}

final class Counter: Sendable {
    private let count = Mutex(0)

    var value: Int { count.withLock { $0 } }

    @discardableResult
    func add(_ change: Int) -> Int {
        count.withLock { count in
            count += change
            return count
        }
    }
}

@Test func `between two runs the reason is visible`() async throws {
    let status = try await Simulation.run { clock in
        let worker = work("test", quiet: .seconds(1)) { _ in throw URLError(.notConnectedToInternet) }
        try await clock.sleep(.milliseconds(40))
        return worker.status
    }
    guard case .waiting(restarts: 0, let failure) = status else { return #expect(Bool(false), "\(status)") }
    #expect(failure.kind == .unavailable && !failure.reason.isEmpty)
}

@Test func `a run that ignores everything is left behind, and nothing it does counts`() async throws {
    try await Simulation.run { clock in
        let step = WorkerCase.Step(
            after: nil, every: nil, fail: nil, crash: nil, silent: nil, finish: nil, ignoresStop: true)
        let worker = work("test", quiet: .seconds(1)) { try await perform(step, $0, clock) }
        try await clock.sleep(.seconds(1))
        let started = clock.now
        #expect(await worker.stop(within: .milliseconds(500)) == .forced)
        #expect(clock.now - started == .milliseconds(500))
        try await clock.sleep(.seconds(60))
        #expect(worker.status == .stopped)
    }
}

@Test func `a silent run has ended before the next one starts`() async throws {
    try await Simulation.run { clock in
        let (alive, runs) = (Counter(), Counter())
        let most = Mutex(0)
        let worker = work("test", quiet: .seconds(1)) { _ in
            runs.add(1)
            let now = alive.add(1)
            defer { alive.add(-1) }
            most.withLock { $0 = max($0, now) }
            do { try await clock.sleep(.seconds(86_400)) } catch {
                // It takes a moment to clean up.
                await Task(executorPreference: clock) { try? await clock.sleep(.milliseconds(500)) }.value
            }
        }
        try await clock.sleep(.seconds(5))
        withExtendedLifetime(worker) {}
        #expect(runs.value > 1)
        #expect(most.withLock { $0 } == 1)
    }
}

@Test func `a gap that nobody saw brings back work that was given up`() async throws {
    try await Simulation.run { clock in
        let (need, runs) = (Need(), Counter())
        let worker = work("test", quiet: .seconds(1), restarts: 0, needs: [need]) { run in
            if runs.add(1) == 1 { throw Failure(.unavailable, "no route to host") }
            while true {
                run.alive()
                try await clock.sleep(.milliseconds(100))
            }
        }
        try await clock.sleep(.milliseconds(500))
        #expect(worker.status == .failed(restarts: 0, Failure(.unavailable, "no route to host")))
        need.isMissing(Failure(.unavailable, "no network"))
        need.isThere()
        try await clock.sleep(.milliseconds(500))
        #expect(worker.status == .running(restarts: 0))
        #expect(runs.value == 2)
    }
}

@Test func `a status reads the same in every language`() throws {
    let failure = Failure(.timeout, "a")
    let written = #"{"kind":"timeout","peer":"","reason":"a","attempts":0}"#
    for (status, json) in [
        (Worker.Status.running(restarts: 0), #"{"restarts":0,"state":"running"}"#),
        (.waiting(restarts: 1, failure), #"{"failure":\#(written),"restarts":1,"state":"waiting"}"#),
        (.failed(restarts: 5, failure), #"{"failure":\#(written),"restarts":5,"state":"failed"}"#),
        (.resting(failure), #"{"failure":\#(written),"state":"resting"}"#), (.done, #"{"state":"done"}"#),
        (.stopped, #"{"state":"stopped"}"#),
    ] {
        #expect(try JSON(status) == JSON(reading: Data(json.utf8)))
        #expect(try JSONDecoder().decode(Worker.Status.self, from: Data(json.utf8)) == status)
    }
}

struct QueueCase: Checked {
    static let known: Set = ["capacity", "sends", "within", "takeAt", "readerGone", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let capacity: Int
    let sends: Int
    let within: Int
    let takeAt: Int?
    let readerGone: Bool?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["sent", "failure", "took"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let sent: Int
        let failure: ExpectedFailure?
        let took: [Int]?
    }
}

@Test(arguments: try cases("work", "queue", QueueCase.self))
func queue(_ one: Case<QueueCase>) async throws {
    let given = one.fields
    try await Simulation.run { clock in
        let queue = Queue<Int>("outgoing", capacity: given.capacity)
        if given.readerGone == true { queue.close() }
        if let time = given.takeAt {
            _ = Task(executorPreference: clock) {
                try await clock.sleep(.milliseconds(time))
                #expect(await queue.take() == 0)
            }
        }
        let sent = Counter()
        let failure = await outcome {
            for number in 0..<given.sends {
                try await queue.send(number, within: .milliseconds(given.within))
                sent.add(1)
            }
        }.failure
        expect(clock.now, given.expect.took)
        #expect(sent.value == given.expect.sent)
        expect(failure, given.expect.failure)
    }
}

@Test func `a queue hands every item on once, in order, and ends when it is closed`() async throws {
    try await Simulation.run { clock in
        let queue = Queue<Int>("jobs", capacity: 2)
        // swiftlint:disable:next boundary_work - the test waits for it
        let reader = Task(executorPreference: clock) {
            var items: [Int] = []
            for await item in queue { items.append(item) }
            return items
        }
        for number in 0..<20 { try await queue.send(number, within: .seconds(1)) }
        queue.close()
        #expect(await reader.value == Array(0..<20))
        #expect(await queue.take() == nil)
    }
}

@Test func `a reader or a sender that goes away takes nothing with it`() async throws {
    try await Simulation.run { clock in
        let queue = Queue<Int>("jobs", capacity: 1)
        let reader = Task(executorPreference: clock) { await queue.take() }
        try await clock.sleep(.milliseconds(1))
        reader.cancel()
        #expect(await reader.value == nil)
        try await queue.send(1, within: .seconds(1))
        let sender = Task(executorPreference: clock) { await outcome { try await queue.send(2, within: .seconds(9)) } }
        try await clock.sleep(.milliseconds(1))
        sender.cancel()
        #expect(await sender.value.failure?.kind == .cancelled)
        #expect(await queue.take() == 1)
        try await queue.send(3, within: .seconds(1))
        #expect(await queue.take() == 3)
    }
}

@Test func `an item that is in the queue was sent, however late that is noticed`() async throws {
    var sent = 0
    let queue = Queue<Int>("jobs", capacity: 1000)
    for number in 0..<1000 where await outcome({ try await queue.send(number, within: .zero) }).failure == nil {
        sent += 1
    }
    queue.close()
    var taken = 0
    for await _ in queue { taken += 1 }
    #expect(taken == sent)
}

@Test func `a sender that gives up does not take a waiting reader with it`() async throws {
    for _ in 0..<300 {
        let queue = Queue<Int>("jobs", capacity: 1)
        let reader = Task { await queue.take() }
        let sender = Task { await outcome { try await queue.send(1, within: .seconds(60)) } }
        sender.cancel()
        let isSent = await sender.value.failure == nil
        if !isSent { try await queue.send(2, within: .seconds(60)) }
        #expect(await reader.value == (isSent ? 1 : 2))
    }
}

@Test func `whoever stops waiting leaves nothing behind`() async {
    let never = Once<Void>()
    for _ in 0..<100 { _ = await never.wait(within: .zero) }
    #expect(never.waiting == 0)
}

#if canImport(UIKit) && !os(watchOS)
import UIKit

@MainActor
@Test func `an app in the background is missing, and one that is only covered is not`() {
    let need = Need.foreground()
    #expect(need.failure == nil)
    let center = NotificationCenter.default
    center.post(name: UIApplication.willResignActiveNotification, object: nil)
    #expect(need.failure == nil)
    center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
    #expect(need.failure?.code?.name == "in_background")
    center.post(name: UIApplication.willEnterForegroundNotification, object: nil)
    #expect(need.failure == nil)
}
#endif
