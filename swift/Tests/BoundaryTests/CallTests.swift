import CryptoKit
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

struct PaceCase: Checked {
    static let known: Set = ["peer", "calls", "expect"]
    static let parts: [String: any Checked.Type] = [
        "peer": CallCase.Step.self, "calls": One.self, "expect": Expect.self,
    ]
    let peer: [CallCase.Step]
    let calls: [One]
    let expect: Expect

    struct One: Checked {
        static let known: Set = ["at", "within", "attempts", "alone"]
        let at: Int
        let within: Int
        let attempts: Int?
        let alone: Bool?
    }

    struct Expect: Checked {
        static let known: Set = ["calls", "asked"]
        static let parts: [String: any Checked.Type] = ["calls": CallExpect.self]
        let calls: [CallExpect]
        let asked: Int
    }
}

@Test(arguments: try cases("call", "pace", PaceCase.self))
func pace(_ one: Case<PaceCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let (peer, pace) = (Peer(), Pace())
        let calls = given.calls.map { call in
            Task(executorPreference: simulation) { () -> (String?, Failure?, Duration) in
                try await simulation.sleep(until: .milliseconds(call.at))
                let (answer, failure) = await outcome {
                    try await Boundary.call(
                        "peer", within: .milliseconds(call.within), attempts: call.attempts ?? 1,
                        pace: call.alone == true ? nil : pace
                    ) { _ in
                        let number = peer.tried.withLock { tried in
                            tried += 1
                            return tried
                        }
                        return try await peer.perform(given.peer[min(number, given.peer.count) - 1], limit: nil)
                    }
                }
                return (answer, failure, simulation.now - .milliseconds(call.at))
            }
        }
        #expect(calls.count == given.expect.calls.count)
        for (call, expected) in zip(calls, given.expect.calls) {
            let (answer, failure, took) = try await call.value
            #expect(answer == expected.answer)
            expect(failure, expected.failure)
            expect(took, expected.took)
        }
        #expect(peer.tried.withLock { $0 } == given.expect.asked)
    }
}

/// Something that arrives in pieces, for `stream` and `download`.
struct Piece: Checked {
    static let known: Set = ["after", "text", "hex"]
    let after: Int?
    let text: String?
    let hex: String?

    var data: Data {
        get throws {
            if let text { return Data(text.utf8) }
            let digits = Array(try #require(hex))
            return Data(
                try stride(from: 0, to: digits.count, by: 2).map {
                    try #require(UInt8(String(digits[$0...($0 + 1)]), radix: 16))
                })
        }
    }

    static func arriving(_ pieces: [Piece], _ ends: String, isStopped: Counter) -> AsyncThrowingStream<Data, any Error>
    {
        let next = Mutex(0)
        return AsyncThrowingStream {
            do {
                let index = next.withLock { next in
                    next += 1
                    return next - 1
                }
                if index < pieces.count {
                    try await Time.sleep(.milliseconds(pieces[index].after ?? 0))
                    return try pieces[index].data
                }
                switch ends {
                case "closed": return nil
                case "cut": throw Failure(.unavailable, "the connection was cut")
                default:
                    try #require(ends == "open")
                    try await Time.sleep(.seconds(86_400))
                    return nil
                }
            } catch is CancellationError {
                isStopped.add(1)
                throw CancellationError()
            }
        }
    }
}

struct StreamCase: Checked {
    static let known: Set = ["pieces", "ends", "quiet", "limit", "stopAfter", "expect"]
    static let parts: [String: any Checked.Type] = ["pieces": Piece.self, "expect": Expect.self]
    let pieces: [Piece]
    let ends: String
    let quiet: Int
    let limit: Int
    let stopAfter: Int?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["lines", "failure", "took", "stopped"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let lines: [String]
        let failure: ExpectedFailure?
        let took: [Int]?
        let stopped: Bool?
    }
}

@Test(arguments: try cases("call", "stream", StreamCase.self))
func stream(_ one: Case<StreamCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let isStopped = Counter()
        let chunks = Piece.arriving(given.pieces, given.ends, isStopped: isStopped)
        var read: [String] = []
        let (_, failure) = await outcome {
            for try await line in Boundary.lines(of: chunks, quiet: .milliseconds(given.quiet), limit: given.limit) {
                read.append(line)
                if read.count == given.stopAfter { break }
            }
        }
        expect(simulation.now, given.expect.took)
        #expect(read == given.expect.lines)
        expect(failure, given.expect.failure)
        try await simulation.sleep(.milliseconds(1))
        if let stopped = given.expect.stopped { #expect((isStopped.value > 0) == stopped) }
    }
}

struct DownloadCase: Checked {
    static let known: Set = ["stored", "pieces", "ends", "quiet", "limit", "digest", "leaveAt", "expect"]
    static let parts: [String: any Checked.Type] = ["pieces": Piece.self, "expect": Expect.self]
    let stored: String?
    let pieces: [Piece]
    let ends: String
    let quiet: Int
    let limit: Int
    let digest: String?
    let leaveAt: Int?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["stored", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let stored: String?
        let failure: ExpectedFailure?
    }
}

@Test(arguments: try cases("call", "download", DownloadCase.self))
func download(_ one: Case<DownloadCase>) async throws {
    let given = one.fields
    try await withFolder { folder in
        let url = folder.appending(path: "file")
        if let stored = given.stored { try replace(url, with: Data(stored.utf8)) }
        let whole = try given.pieces.reduce(into: Data()) { $0 += try $1.data }
        let digest: String? =
            switch given.digest {
            case "right": SHA256.hash(data: whole).map { String(format: "%02x", $0) }.joined()
            case "wrong": String(repeating: "0", count: 64)
            default: nil
            }
        let failure = try await Simulation.run { simulation in
            let chunks = Piece.arriving(given.pieces, given.ends, isStopped: Counter())
            let task = Task(executorPreference: simulation) {
                let feed = Feed("peer", quiet: .milliseconds(given.quiet), pieces(of: chunks))
                return await outcome { try await save(feed, to: url, limit: given.limit, sha256: digest) }.failure
            }
            if let time = given.leaveAt {
                try await simulation.sleep(.milliseconds(time))
                task.cancel()
            }
            return await task.value
        }
        if given.leaveAt != nil { #expect(failure?.kind == .cancelled) } else { expect(failure, given.expect.failure) }
        let content = try? String(contentsOf: url, encoding: .utf8)
        #expect(content == given.expect.stored)
        let left = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        #expect(left == (given.expect.stored == nil ? [] : ["file"]))
    }
}

@Test @MainActor func `a download from the main actor does not write there`() async throws {
    try await withFolder { folder in
        let url = folder.appending(path: "file")
        // The main thread stands still from the first piece on, until the file is there or this gives up.
        let isBlocked = Once<Void>()
        let feed = Feed("peer", quiet: .seconds(60)) { hand in
            await isBlocked.wait()
            _ = await hand(Data("a".utf8))
        }
        let saving = Task { try await save(feed, to: url, limit: 9, sha256: nil) }
        try await Task.sleep(for: .milliseconds(100))
        isBlocked.settle(())
        let deadline = ContinuousClock.now + .seconds(20)
        while !FileManager.default.fileExists(atPath: url.path), ContinuousClock.now < deadline { usleep(1000) }
        #expect(FileManager.default.fileExists(atPath: url.path))
        try await saving.value
    }
}

@Test func `times without end do not overflow`() async throws {
    for time in [Duration.seconds(Int64.max), .seconds(Int64.min), .seconds(Int64.max) * 5] {
        #expect((time.milliseconds > 0) == (time > .zero))
    }
    let pace = Pace()
    let tried = Counter()
    for _ in 0..<2 {
        _ = await outcome {
            try await Boundary.call("peer", within: .seconds(Int64.max), pace: pace) { _ in
                if tried.add(1) == 1 { throw Failure(.unavailable, "slow down", retryAfter: .milliseconds(10)) }
            }
        }
    }
    #expect(tried.value == 2)
}

@Test func `a download without a place names the file and asks for nothing`() async throws {
    let asked = Counter()
    let feed = Feed("peer", quiet: .seconds(60)) { _ in asked.add(1) }
    let url = URL(filePath: "/dev/null/file")
    let failure = await outcome { try await save(feed, to: url, limit: 9, sha256: nil) }.failure
    #expect(failure?.peer == url.path)
    #expect(asked.value == 0)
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
/// What `program` and `lines` run.
struct ProgramCase: Checked {
    static let known: Set = [
        "within", "quiet", "limit", "script", "input", "inputLength", "accept", "errors", "stopAfter", "expect",
    ]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    /// The deadline of `program`.
    let within: Int?
    /// The longest silence of `lines`.
    let quiet: Int?
    let limit: Int?
    let script: String?
    let input: String?
    let inputLength: Int?
    let accept: Set<Int32>?
    let errors: Bool?
    let stopAfter: Int?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = [
            "answer", "answerLength", "status", "lines", "failure", "took", "wrote", "leavesNothing",
        ]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let answer: String?
        let answerLength: Int?
        let status: Int32?
        let lines: [String]?
        let failure: ExpectedFailure?
        let took: [Int]?
        let wrote: String?
        let leavesNothing: Bool?
    }

    func program(_ mark: String, _ file: URL) -> Program {
        let input = input ?? inputLength.map { String(repeating: "x", count: $0) }
        return Program(
            script == nil ? "a-program-that-does-not-exist" : "sh", script.map { ["-c", $0, mark, file.path] } ?? [],
            input: input.map { Data($0.utf8) }, accept: accept ?? [])
    }

    /// What is true once everything has come to its end.
    func checkEnd(_ mark: String, _ file: URL) async throws {
        let deadline = ContinuousClock.now + .seconds(60)
        let wrote = { try? String(contentsOf: file, encoding: .utf8) }
        while wrote() != expect.wrote, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        #expect(wrote() == expect.wrote)
        guard expect.leavesNothing == true else { return }
        while try await isLeft(mark), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        #expect(try await !isLeft(mark))
    }
}

/// Whether a process with this mark in its arguments is still alive.
func isLeft(_ mark: String) async throws -> Bool {
    // Its way to say that nothing was found.
    let search = Program("pgrep", ["-f", mark], accept: [1])
    return try await search.run(within: .seconds(60), limit: 64 * 1024).status == 0
}

/// Some have to be up and running within a fraction of a second, which they are not when all of them start at once.
private let programs = Turns(6)

@Test(arguments: try cases("call", "program", ProgramCase.self))
func program(_ one: Case<ProgramCase>) async throws {
    let given = one.fields
    let mark = "foundation-\(UUID().uuidString)"
    await programs.begin()
    defer { programs.end() }
    try await withFolder { folder in
        let file = folder.appending(path: "wrote")
        let program = given.program(mark, file)
        let started = ContinuousClock.now
        let (output, failure) = await outcome {
            try await program.run(within: .milliseconds(#require(given.within)), limit: given.limit ?? 64 * 1024)
        }
        expect(started.duration(to: .now), given.expect.took)
        let text = await outcome { try output?.text() }
        expect(failure ?? text.failure, given.expect.failure)
        if let length = given.expect.answerLength {
            #expect(output?.data.count == length)
        } else {
            #expect(text.value ?? nil == given.expect.answer)
        }
        if let status = given.expect.status { #expect(output?.status == status) }
        try await given.checkEnd(mark, file)
    }
}

@Test(arguments: try cases("call", "lines", ProgramCase.self))
func lines(_ one: Case<ProgramCase>) async throws {
    let given = one.fields
    let mark = "foundation-\(UUID().uuidString)"
    await programs.begin()
    defer { programs.end() }
    try await withFolder { folder in
        let file = folder.appending(path: "wrote")
        let quiet = Duration.milliseconds(try #require(given.quiet))
        let lines = given.program(mark, file).lines(
            quiet: quiet, limit: given.limit ?? 64 * 1024, errors: given.errors ?? false)
        let started = ContinuousClock.now
        var read: [String] = []
        let (_, failure) = await outcome {
            for try await line in lines {
                read.append(line)
                if read.count == given.stopAfter { break }
            }
        }
        expect(started.duration(to: .now), given.expect.took)
        #expect(read == given.expect.lines)
        expect(failure, given.expect.failure)
        try await given.checkEnd(mark, file)
    }
}

@Test func `a reader that goes away while it waits for a line ends the program`() async throws {
    let mark = "foundation-\(UUID().uuidString)"
    let first = Once<String>()
    let task = Task {
        let program = Program("sh", ["-c", "echo a; while :; do sleep 0.1; done", mark])
        for try await line in program.lines(quiet: nil, limit: 100) { first.settle(line) }
    }
    #expect(await first.wait() == "a")
    task.cancel()
    #expect(await outcome { try await task.value }.failure?.kind == .cancelled)
    while try await isLeft(mark) { try await Task.sleep(for: .milliseconds(20)) }
}

@Test func `a program does not outlive the process that gave up on it`() async throws {
    let mark = "foundation-\(UUID().uuidString)"
    #expect(try await Program(helper, ["leave", mark]).run(within: .seconds(60), limit: 99).text() == "timeout")
    // The first look can come before the signal has arrived.
    try await Task.sleep(for: .milliseconds(200))
    #expect(try await !isLeft(mark))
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
