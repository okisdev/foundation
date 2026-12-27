import Foundation
import Synchronization
import Testing

@testable import Boundary

/// Keeps every record, and hangs or fails when a test says so.
private final class Memory: LogPlace {
    let records = Shared<[Record]>([])
    let refusals = Shared(0)
    let gate = Once<Void>()

    init(isOpen: Bool = true) { if isOpen { gate.settle(()) } }

    func write(_ record: Record) async throws {
        await gate.wait()
        try refusals.withLock { refusals in
            guard refusals > 0 else { return }
            refusals -= 1
            throw Failure(.unavailable, "the disk is full")
        }
        records.withLock { $0.append(record) }
    }
}

struct WrittenCase: Checked {
    static let known: Set = ["record", "expect"]
    static let parts: [String: any Checked.Type] = ["record": Given.self, "expect": Expect.self]
    let record: Given
    let expect: Expect

    struct Given: Checked {
        static let known: Set = ["level", "from", "says", "with", "private", "failure"]
        let level: Record.Level
        let from: String
        let says: String
        let with: [String: Record.Value]?
        let `private`: [String: Record.Value]?
        let failure: Failure?
    }

    struct Expect: Checked {
        static let known: Set = ["whole", "shared"]
        let whole: JSON
        let shared: JSON
    }
}

@Test(arguments: try cases("log", "written", WrittenCase.self))
func written(_ one: Case<WrittenCase>) async throws {
    let given = one.fields.record
    #expect(given.says == "it began")
    try await Simulation.run { _ in
        let memory = Memory()
        await Log.$book.withValue(Logbook(memory)) {
            let (values, others) = (given.with ?? [:], given.private ?? [:])
            switch given.level {
            case .info: Log.info(given.from, "it began", with: values, private: others, failure: given.failure)
            case .warning: Log.warning(given.from, "it began", with: values, private: others, failure: given.failure)
            case .error: Log.error(given.from, "it began", with: values, private: others, failure: given.failure)
            }
            #expect(await Log.flush(within: .seconds(1)))
        }
        let record = try #require(memory.records.withLock { $0.first })
        #expect(try JSON(record) == one.fields.expect.whole)
        #expect(record.shared == one.fields.expect.shared)
        #expect(try JSON(record).decode(Record.self) == record)
        #expect(try !JSON(record).bytes().contains(UInt8(ascii: "\n")))
    }
}

struct EndsCase: Checked {
    static let known: Set = ["work", "delivery", "aside", "expect"]
    static let parts: [String: any Checked.Type] = [
        "work": Working.self, "delivery": Delivering.self, "expect": Expect.self,
    ]
    let work: Working?
    let delivery: Delivering?
    let aside: String?
    let expect: [Expect]

    struct Working: Checked {
        static let known: Set = ["restarts", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let restarts: Int
        let failure: ExpectedFailure
    }

    struct Delivering: Checked {
        static let known: Set = ["lasts", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let lasts: Int
        let failure: ExpectedFailure
    }

    struct Expect: Checked {
        static let known: Set = ["level", "from", "says", "with", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let level: Record.Level
        let from: String
        let says: String
        let with: [String: Record.Value]?
        let failure: ExpectedFailure
    }
}

/// A place that holds one text.
private struct TextSlot: Slot {
    let name = "settings"
    let text: String

    func read() -> Data? { Data(text.utf8) }
    func write(_: Data) {}
    func setAside() -> String { "settings.unreadable-1" }
}

@Test(arguments: try cases("log", "ends", EndsCase.self))
func ends(_ one: Case<EndsCase>) async throws {
    let given = one.fields
    try #require([given.work != nil, given.delivery != nil, given.aside != nil].count { $0 } == 1)
    try await Simulation.run { clock in
        let memory = Memory()
        try await Log.$book.withValue(Logbook(memory)) {
            if let working = given.work {
                let worker = work("sync", quiet: .seconds(1), restarts: working.restarts) { _ in
                    throw working.failure.made
                }
                try await clock.sleep(until: .seconds(600))
                await worker.stop(within: .seconds(1))
            }
            if let delivery = given.delivery {
                let outbox = try Outbox<Letter>(SharedSlot(), room: 1)
                try outbox.add(Letter())
                while let next = try await deliver(
                    outbox, to: "mail", within: .seconds(1), lasts: .milliseconds(delivery.lasts),
                    { _ in throw delivery.failure.made })
                { try await clock.sleep(next) }
            }
            if let text = given.aside { _ = try Store(TextSlot(text: text), initial: Letter()) }
            #expect(await Log.flush(within: .seconds(1)))
        }
        let records = memory.records.withLock { $0 }
        #expect(records.count == given.expect.count, "\(records)")
        for (record, expected) in zip(records, given.expect) {
            #expect(record.level == expected.level)
            #expect(record.from == expected.from)
            #expect(record.says == expected.says)
            #expect(record.with == expected.with ?? [:])
            expect(record.failure, expected.failure)
        }
    }
}

struct LogFileCase: Checked {
    static let known: Set = ["size", "before", "records", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let size: Int
    let before: String?
    let records: Int
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["last", "least"]
        let last: Int
        let least: Int
    }
}

private func inFolder(_ body: (URL) async throws -> Void) async throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: "log-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    try await body(folder)
}

/// The numbers of the records, and the size of all files together.
private func look(_ log: FileLog, _ folder: URL) async throws -> (numbers: [Int], size: Int) {
    let numbers = try await log.records().map { record in try JSON(try #require(record.with["n"])).decode(Int.self) }
    let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    return (numbers, try files.reduce(0) { $0 + (try Data(contentsOf: $1).count) })
}

@Test(arguments: try cases("log", "file", LogFileCase.self))
func file(_ one: Case<LogFileCase>) async throws {
    let given = one.fields
    try await inFolder { folder in
        let url = folder.appending(path: "app.log")
        if let before = given.before { try replace(url, with: Data(before.utf8)) }
        let log = FileLog(url, size: given.size)
        let book = Logbook(log)
        await Log.$book.withValue(book) {
            for number in 1...given.records {
                Log.info("test", "numbered", with: ["n": .number(number)])
                if number % 500 == 0 { #expect(await Log.flush(within: .seconds(60))) }
            }
            #expect(await Log.flush(within: .seconds(60)))
        }
        let (numbers, size) = try await look(log, folder)
        #expect(numbers.last == given.expect.last)
        #expect(numbers.count >= given.expect.least)
        #expect(numbers == Array((numbers.first ?? 0)..<(numbers.first ?? 0) + numbers.count))
        #expect(size <= given.size)
        let mode = try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int
        #expect(mode == 0o600)
    }
}

struct FullCase: Checked {
    static let known: Set = ["records", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let records: Int
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["written", "lost"]
        let written: Int
        let lost: Int
    }
}

private func lost(_ records: [Record]) -> [Record.Value] {
    records.filter { $0.from == "log" && $0.says == "records were lost" }.compactMap { $0.with["count"] }
}

@Test(arguments: try cases("log", "full", FullCase.self))
func full(_ one: Case<FullCase>) async throws {
    let expected = one.fields.expect
    try await Simulation.run { clock in
        let memory = Memory(isOpen: false)
        await Log.$book.withValue(Logbook(memory)) {
            for _ in 1...one.fields.records { Log.info("test", "numbered") }
            #expect(await !Log.flush(within: .seconds(1)))
            memory.gate.settle(())
            #expect(await Log.flush(within: .seconds(1)))
        }
        let records = memory.records.withLock { $0 }
        #expect(records.count { $0.from == "test" } == expected.written)
        #expect(lost(records) == (expected.lost > 0 ? [.number(expected.lost)] : []))
    }
}

@Test func `what cannot be written is counted, and the log goes on`() async throws {
    try await Simulation.run { _ in
        let memory = Memory()
        memory.refusals.withLock { $0 = 3 }
        await Log.$book.withValue(Logbook(memory)) {
            Log.info("test", "one")
            #expect(await Log.flush(within: .seconds(1)))
            Log.info("test", "two")
            #expect(await Log.flush(within: .seconds(1)))
            #expect(memory.records.withLock { $0.isEmpty })
            memory.refusals.withLock { $0 = 0 }
            Log.info("test", "three")
            #expect(await Log.flush(within: .seconds(1)))
        }
        let records = memory.records.withLock { $0 }
        #expect(records.map(\.says) == ["records were lost", "three"])
        #expect(lost(records) == [2])
    }
}

@Test func `a log keeps to a smaller size, and begins again when somebody deletes it`() async throws {
    try await inFolder { folder in
        let url = folder.appending(path: "app.log")
        let book = { (size: Int) in FileLog(url, size: size) }
        let large = book(100_000)
        for number in 1...500 { try await large.write(Record(.info, "test", "numbered", with: ["n": .number(number)])) }
        let small = book(2000)
        try await small.write(Record(.info, "test", "numbered", with: ["n": 501]))
        let (numbers, size) = try await look(small, folder)
        #expect(numbers.last == 501 && numbers.count > 5)
        #expect(size <= 2000)

        try FileManager.default.removeItem(at: folder)
        #expect(try await small.records().isEmpty)
        try await small.write(Record(.info, "test", "numbered", with: ["n": 502]))
        #expect(try await look(small, folder).numbers == [502])
        let long = Record(.info, "test", "long", private: ["text": .text(String(repeating: "a", count: 3000))])
        #expect(await outcome { try await small.write(long) }.failure?.kind == .tooLarge)
    }
}

@Test func `only its owner can read a log that was there before`() async throws {
    try await inFolder { folder in
        let paths = ["app.log", "app.log.old"].map { folder.appending(path: $0).path }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for path in paths {
            try replace(URL(filePath: path), with: Data())
            try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: path)
        }
        try await FileLog(folder.appending(path: "app.log"), size: 1000).write(Record(.info, "test", "numbered"))
        for path in paths {
            #expect(try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int == 0o600)
        }
    }
}

@Test func `a report holds nothing that names somebody`() async throws {
    try await inFolder { folder in
        let log = FileLog(folder.appending(path: "app.log"), size: 100_000)
        try await log.write(
            Record(
                .error, "test", "it failed", with: ["tries": 2], private: ["path": "/Users/ada"],
                failure: Failure(.refused, "ada may not").by("ada.example")))
        let report = try await log.shared()
        #expect(!report.contains("ada") && report.hasSuffix("\n"))
        #expect(try await log.records().first?.private == ["path": "/Users/ada"])
    }
}

@Test func `the failure of work that only ended is recorded nowhere`() async throws {
    try await Simulation.run { _ in
        let memory = Memory()
        await Log.$book.withValue(Logbook(memory)) {
            Log.warning("test", "it ended", failure: Failure(.cancelled, "the caller went away"))
            #expect(await Log.flush(within: .seconds(1)))
        }
        #expect(memory.records.withLock { $0.isEmpty })
    }
}

@Test func `a value is a text or a number`() {
    #expect(throws: (any Error).self) { try JSON.bool(true).decode(Record.Value.self) }
    #expect(Record.Value.number(.infinity) == "inf")
}
