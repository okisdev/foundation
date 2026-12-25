import Foundation
import Synchronization
import Testing

@testable import Boundary

struct CallCase: Checked {
    static let known: Set = ["within", "attempts", "limit", "cancelAt", "peer", "expect"]
    static let parts: [String: any Checked.Type] = ["peer": Step.self, "expect": CallExpect.self]
    let within: Int
    let attempts: Int?
    let limit: Int?
    let cancelAt: Int?
    let peer: [Step]
    let expect: CallExpect

    struct Step: Checked {
        static let known: Set = [
            "after", "answer", "unavailable", "refuse", "refuseLength", "unavailableLength", "retryAfter", "hang",
            "stream",
        ]
        static let parts: [String: any Checked.Type] = ["stream": Stream.self]
        let after: Int?
        let answer: String?
        let unavailable: String?
        let refuse: String?
        let refuseLength: Int?
        let unavailableLength: Int?
        let retryAfter: Int?
        let hang: Bool?
        let stream: Stream?
    }

    struct Stream: Checked {
        static let known: Set = ["chunks", "size", "every"]
        let chunks: Int
        let size: Int
        let every: Int
    }
}

struct CallExpect: Checked {
    static let known: Set = [
        "answer", "failure", "reasonLength", "attempts", "took", "stopped",
    ]
    static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
    let answer: String?
    let failure: ExpectedFailure?
    let reasonLength: Int?
    let attempts: Int?
    let took: [Int]?
    let stopped: Bool?
}

/// Notes when the work of a peer is cut off before its end.
private final class Peer: Sendable {
    let isStopped = Mutex(false)
    let tried = Mutex(0)

    func perform(_ step: CallCase.Step, limit: Int?) async throws -> String {
        do {
            try await Time.sleep(.milliseconds(step.after ?? 0))
            if step.hang == true { try await Time.sleep(.seconds(86_400)) }
            if let stream = step.stream {
                let sent = Mutex(0)
                let chunks = AsyncThrowingStream<Data, any Error> {
                    guard sent.withLock({ $0 }) < stream.chunks else { return nil }
                    try await Time.sleep(.milliseconds(stream.every))
                    sent.withLock { $0 += 1 }
                    return Data(repeating: UInt8(ascii: "x"), count: stream.size)
                }
                defer { if sent.withLock({ $0 }) < stream.chunks { isStopped.withLock { $0 = true } } }
                return String(decoding: try await read(chunks, limit: try #require(limit)), as: UTF8.self)
            }
        } catch is CancellationError {
            isStopped.withLock { $0 = true }
            throw CancellationError()
        }
        if let reason = step.unavailable {
            throw Failure(.unavailable, reason, retryAfter: step.retryAfter.map { .milliseconds($0) })
        }
        if let length = step.unavailableLength { throw Failure(.unavailable, String(repeating: "x", count: length)) }
        if let length = step.refuseLength { throw Failure(.refused, String(repeating: "x", count: length)) }
        if let reason = step.refuse { throw Failure(.refused, reason) }
        return try #require(step.answer)
    }
}

@Test(arguments: try cases("call", "call", CallCase.self))
func call(_ one: Case<CallCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let peer = Peer()
        let started = simulation.now
        let task = Task(executorPreference: simulation) { () -> ((String?, Failure?), Duration) in
            let result = await outcome {
                try await Boundary.call("peer", within: .milliseconds(given.within), attempts: given.attempts ?? 1) {
                    attempt in
                    peer.tried.withLock { $0 = attempt.number }
                    let step = given.peer[min(attempt.number, given.peer.count) - 1]
                    return try await peer.perform(step, limit: given.limit)
                }
            }
            return (result, simulation.now - started)
        }
        if let time = given.cancelAt {
            try await simulation.sleep(.milliseconds(time))
            task.cancel()
        }
        let ((answer, failure), took) = await task.value
        // What the call left behind ends now.
        try await simulation.sleep(.milliseconds(1))
        #expect(answer == given.expect.answer)
        expect(failure, given.expect.failure)
        expect(took, given.expect.took)
        let tried = peer.tried.withLock { $0 }
        #expect(tried == given.expect.attempts)
        if let failure {
            #expect(failure.attempts == tried)
            #expect(failure.peer == "peer")
        }
        if let length = given.expect.reasonLength { #expect(failure?.reason.count == length) }
        if let stopped = given.expect.stopped { #expect(peer.isStopped.withLock { $0 } == stopped) }
    }
}

@Test func `an operation that ignores its cancellation does not hold up its caller`() async throws {
    let (failure, took) = try await Simulation.run { clock in
        let answer = Once<Void>()
        defer { answer.settle(()) }
        let started = clock.now
        let failure = await outcome {
            try await Boundary.call("disk", within: .milliseconds(50)) { _ in await answer.wait() }
        }.failure
        return (failure, clock.now - started)
    }
    #expect(failure?.kind == .timeout)
    #expect(took == .milliseconds(50))
}

@Test func `an answer that kept its thread past the deadline is late`() async {
    let (_, failure) = await outcome {
        try await Boundary.call("disk", within: .milliseconds(5)) { _ in usleep(20_000) }
    }
    #expect(failure?.kind == .timeout)
}

@Test func `a shorter deadline inside keeps its words`() async throws {
    let failure = try await Simulation.run { _ in
        await outcome {
            try await Boundary.call("peer", within: .seconds(60), attempts: 2) { attempt in
                if attempt.number == 1 { throw Failure(.unavailable, "starting") }
                try await Boundary.call("disk", within: .milliseconds(50)) { _ in try await Time.sleep(.seconds(9)) }
            }
        }.failure
    }
    #expect(failure?.description == "disk: no answer within 50 ms")
}

@Test func `waits double up to the longest and differ`() {
    for (failures, full) in [(1, 100), (2, 200), (3, 400), (7, 5000), (.max, 5000)] {
        let waits = (0..<200).map { _ in backoff(failures, longest: .seconds(5)) }
        #expect(waits.allSatisfy { (.milliseconds(full / 2)...(.milliseconds(full))).contains($0) })
        #expect(Set(waits).count > 1)
    }
}

@Test func `an error of the system is a failure of its kind`() throws {
    struct Mistake: Error { let id: Int }
    let missing = #expect(throws: (any Error).self) { try Data(contentsOf: URL(filePath: "/no/such/file")) }
    #expect(Failure(try #require(missing)).kind == .refused)
    #expect(Failure(URLError(.timedOut)).kind == .timeout)
    #expect(Failure(URLError(.notConnectedToInternet)).kind == .unavailable)
    #expect(Failure(URLError(.unsupportedURL)).kind == .refused)
    #expect(Failure(POSIXError(.ECONNREFUSED)).kind == .unavailable)
    #expect(Failure(POSIXError(.EACCES)).kind == .refused)
    #expect(Failure(CancellationError()).kind == .cancelled)
    let mistake = Failure(Mistake(id: 7))
    #expect(mistake.kind == .broken)
    #expect(mistake.reason == "Mistake(id: 7)")
}

@Test func `a failure reads the same in every language`() throws {
    let json = #"{"attempts":1,"kind":"too_large","peer":"registry","reason":"the answer is larger than 5 bytes"}"#
    let failure = try JSONDecoder().decode(Failure.self, from: Data(json.utf8))
    #expect(failure == Failure(.tooLarge, "the answer is larger than 5 bytes").by("registry"))
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    #expect(String(decoding: try encoder.encode(failure), as: UTF8.self) == json)
}

#if os(macOS)
struct ProgramCase: Checked {
    static let known: Set = ["within", "limit", "script", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let within: Int
    let limit: Int?
    let script: String?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["answer", "failure", "took", "leavesNothing"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let answer: String?
        let failure: ExpectedFailure?
        let took: [Int]?
        let leavesNothing: Bool?
    }
}

/// Whether a process with this mark in its arguments is still alive.
private func isLeft(_ mark: String) async throws -> Bool {
    do {
        _ = try await Program("pgrep", ["-f", mark]).run(within: .seconds(60), limit: 64 * 1024)
        return true
    } catch {
        // Its way to say that nothing was found. Anything else means that nobody looked.
        try #require(error.reason == "it ended with exit status 1")
        return false
    }
}

@Test(arguments: try cases("call", "program", ProgramCase.self))
func program(_ one: Case<ProgramCase>) async throws {
    let given = one.fields
    let mark = "foundation-\(UUID().uuidString)"
    let program = given.script.map { Program("sh", ["-c", $0, mark]) } ?? Program("a-program-that-does-not-exist")
    let started = ContinuousClock.now
    let (text, failure) = await outcome {
        try await program.run(within: .milliseconds(given.within), limit: given.limit ?? 64 * 1024).text()
    }
    expect(started.duration(to: .now), given.expect.took)
    expect(failure, given.expect.failure)
    #expect(text == given.expect.answer)
    if given.expect.leavesNothing == true {
        let deadline = ContinuousClock.now + .seconds(60)
        while try await isLeft(mark), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(try await !isLeft(mark))
    }
}

@Test func `a program that says a lot on both outputs does not block`() async throws {
    let script = "head -c 300000 /dev/zero >&2; head -c 300000 /dev/zero"
    let output = try await Program("sh", ["-c", script]).run(within: .seconds(60), limit: 300_000)
    #expect(output.data.count == 300_000)
}

@Test func `a program runs in the folder and with the variables it is given`() async throws {
    let program = Program(
        "sh", ["-c", "pwd; echo $COLOR"], variables: ["COLOR": "red"], directory: URL(filePath: "/usr"))
    #expect(try await program.run(within: .seconds(60), limit: 100).text() == "/usr\nred")
}

@Test func `a program ends when its caller goes away`() async throws {
    let mark = "foundation-\(UUID().uuidString)"
    let task = Task {
        try await Program("sh", ["-c", "while :; do sleep 0.1; done", mark]).run(within: .seconds(60), limit: 9)
    }
    while try await !isLeft(mark) { try await Task.sleep(for: .milliseconds(10)) }
    task.cancel()
    #expect(await outcome { try await task.value }.failure?.kind == .cancelled)
    let deadline = ContinuousClock.now + .seconds(60)
    while try await isLeft(mark), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    #expect(try await !isLeft(mark))
}

@Test func `a program whose end nobody kept did not succeed`() async throws {
    #expect(try await Program(helper, ["ignore"]).run(within: .seconds(60), limit: 99).text() == "broken")
}

@Test func `an argument that the system would cut off is refused`() async {
    let failure = await outcome { try await Program("echo", ["a\0b"]).run(within: .seconds(60), limit: 9) }.failure
    #expect(failure?.kind == .refused)
}

@Test func `a folder with the name of a program is passed by`() async throws {
    try await withFolder { folder in
        try FileManager.default.createDirectory(at: folder.appending(path: "echo"), withIntermediateDirectories: false)
        let program = Program("echo", ["a"], variables: ["PATH": "\(folder.path):/bin"])
        #expect(try await program.run(within: .seconds(60), limit: 9).text() == "a")
    }
}
#endif
