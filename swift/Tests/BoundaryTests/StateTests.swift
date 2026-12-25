import Foundation
import Synchronization
import Testing

@testable import Boundary

/// The type that every case of `state.file` uses.
struct Named: Stored {
    static let version = 2
    var name: String

    static func step(from version: Int, _ data: Any) throws -> Any {
        guard version == 1, let fields = data as? [String: Any] else {
            throw Failure(.refused, "there is no step forward from version \(version)")
        }
        return ["name": fields["title"]]
    }
}

private let new = Named(name: "new")

/// A folder that is gone after the test.
func withFolder<Result>(_ body: (URL) async throws -> Result) async throws -> Result {
    let folder = FileManager.default.temporaryDirectory.appending(path: "foundation-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: folder) }
    return try await body(folder)
}

/// Changes whenever the file is replaced.
private func inode(_ url: URL) -> ino_t? {
    var status = stat()
    return stat(url.path, &status) == 0 ? status.st_ino : nil
}

struct FileCase: Checked {
    static let known: Set = ["stored", "set", "meanwhile", "linked", "blocked", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let stored: String?
    let set: Named?
    let meanwhile: Given<String>?
    let linked: Bool?
    let blocked: Bool?
    let expect: Expect

    private enum CodingKeys: CodingKey {
        case stored, set, meanwhile, linked, blocked, expect
    }

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        stored = try fields.decodeIfPresent(String.self, forKey: .stored)
        set = try fields.decodeIfPresent(Named.self, forKey: .set)
        meanwhile =
            fields.contains(.meanwhile) ? Given(value: try fields.decode(String?.self, forKey: .meanwhile)) : nil
        linked = try fields.decodeIfPresent(Bool.self, forKey: .linked)
        blocked = try fields.decodeIfPresent(Bool.self, forKey: .blocked)
        expect = try fields.decode(Expect.self, forKey: .expect)
    }

    struct Expect: Checked {
        static let known: Set = [
            "value", "failure", "after", "written", "setAside", "saveFails", "private", "linked",
        ]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let value: Named?
        let failure: ExpectedFailure?
        let after: Given<After>?
        let written: Bool?
        let setAside: Bool?
        let saveFails: Bool?
        let isPrivate: Bool?
        let linked: Bool?

        private enum CodingKeys: String, CodingKey {
            case value, failure, after, written, setAside, saveFails, linked
            case isPrivate = "private"
        }

        init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            value = try fields.decodeIfPresent(Named.self, forKey: .value)
            failure = try fields.decodeIfPresent(ExpectedFailure.self, forKey: .failure)
            after = fields.contains(.after) ? Given(value: try fields.decode(After?.self, forKey: .after)) : nil
            written = try fields.decodeIfPresent(Bool.self, forKey: .written)
            setAside = try fields.decodeIfPresent(Bool.self, forKey: .setAside)
            saveFails = try fields.decodeIfPresent(Bool.self, forKey: .saveFails)
            isPrivate = try fields.decodeIfPresent(Bool.self, forKey: .isPrivate)
            linked = try fields.decodeIfPresent(Bool.self, forKey: .linked)
        }
    }

    struct After: Codable, Equatable, Sendable {
        let version: Int
        let data: Named
    }
}

/// Tells `null`, which means that there is no file, from a field that is left out.
struct Given<Value: Sendable>: Sendable {
    let value: Value?
}

@Test(arguments: try cases("state", "file", FileCase.self))
func file(_ one: Case<FileCase>) async throws {
    let given = one.fields
    try await withFolder { folder in
        let real = folder.appending(path: "state.json")
        if let stored = given.stored { try replace(real, with: Data(stored.utf8)) }
        var url = real
        if given.linked == true {
            url = folder.appending(path: "link.json")
            try FileManager.default.createSymbolicLink(at: url, withDestinationURL: real)
        }
        let before = inode(real)
        let (store, failure) = await outcome { try Store(FileSlot(url), initial: new) }
        expect(failure, given.expect.failure)
        if let store {
            if let meanwhile = given.meanwhile {
                if let other = meanwhile.value {
                    try replace(real, with: Data(other.utf8))
                } else {
                    try FileManager.default.removeItem(at: real)
                }
            }
            if given.blocked == true { chmod(folder.path, 0o500) }
            let saving = await outcome { if let value = given.set { try store.set(value) } }
            chmod(folder.path, 0o700)
            #expect((saving.failure != nil) == (given.expect.saveFails ?? false))
        }
        #expect(store?.value == given.expect.value)
        let aside = try store?.setAside.map { try String(contentsOfFile: $0, encoding: .utf8) }
        #expect(aside == (given.expect.setAside == true ? given.stored : nil))
        if let after = given.expect.after {
            let data = try FileSlot(real).read()
            #expect(try data.map { try JSONDecoder().decode(FileCase.After.self, from: $0) } == after.value)
        }
        if let written = given.expect.written {
            #expect((inode(real) != before) == written)
            if !written {
                #expect(try FileSlot(real).read().map { String(decoding: $0, as: UTF8.self) } == given.stored)
            }
        }
        if given.expect.isPrivate == true {
            var status = stat()
            #expect(stat(real.path, &status) == 0 && status.st_mode & 0o077 == 0)
        }
        if let linked = given.expect.linked {
            let target = try? FileManager.default.destinationOfSymbolicLink(atPath: url.path)
            #expect((target != nil) == linked)
        }
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(".new") } == [])
    }
}

@Test func `links that lead in a circle are a failure`() async throws {
    try await withFolder { folder in
        let (one, two) = (folder.appending(path: "one"), folder.appending(path: "two"))
        #expect(symlink(two.path, one.path) == 0 && symlink(one.path, two.path) == 0)
        #expect(throws: Failure.self) { try replace(one, with: Data()) }
    }
}

@Test func `a link that leads to a path beside it is followed`() async throws {
    try await withFolder { folder in
        let link = folder.appending(path: "link")
        #expect(symlink("deep/file", link.path) == 0)
        try replace(link, with: Data("a".utf8))
        #expect(try Data(contentsOf: folder.appending(path: "deep/file")) == Data("a".utf8))
    }
}

struct Measured: Stored {
    static let version = 1
    var size: Double
}

@Test func `a value that JSON would change is refused, and one that it keeps is exact`() async throws {
    try await withFolder { folder in
        let slot = FileSlot(folder.appending(path: "measured.json"))
        let store = try Store(slot, initial: Measured(size: 0))
        try store.set(Measured(size: 0.1 + 0.2))
        for size in [Double.infinity, .nan] {
            let failure = await outcome { try store.set(Measured(size: size)) }.failure
            #expect(failure?.kind == .refused)
        }
        #expect(store.value.size == 0.1 + 0.2)
        #expect(try Store(slot, initial: Measured(size: 0)).value.size == 0.1 + 0.2)
    }
}

/// A place that takes its time to save.
private final class SleepingSlot: Slot {
    let name = "sleeping"
    let isSaving = Once<Void>()
    let gate = DispatchSemaphore(value: 0)

    func read() -> Data? { nil }
    func write(_: Data) {
        isSaving.settle(())
        gate.wait()
    }
    func setAside() -> String { name }
}

@Test func `whoever reads a value does not wait for a save`() async throws {
    let slot = SleepingSlot()
    let store = try Store(slot, initial: new)
    let saving = Task.detached { try store.set(Named(name: "b")) }
    await slot.isSaving.wait()
    let read = Once<String>()
    Thread.detachNewThread { read.settle(store.value.name) }
    #expect(await read.wait(within: .seconds(10)) == "new")
    slot.gate.signal()
    try await saving.value
    #expect(store.value.name == "b")
}

@Test func `a change can read the store`() async throws {
    try await withFolder { folder in
        let store = try Store(FileSlot(folder.appending(path: "a.json")), initial: new)
        try store.update { $0.name = store.value.name + "er" }
        #expect(store.value.name == "newer")
    }
}

@Test func `of many changes at once none is lost`() async throws {
    try await withFolder { folder in
        let slot = FileSlot(folder.appending(path: "count.json"))
        let store = try Store(slot, initial: Measured(size: 0))
        // On threads of its own, because each save waits for the disk, and all of them would take every thread that tasks have.
        await withCheckedContinuation { done in
            Thread.detachNewThread {
                DispatchQueue.concurrentPerform(iterations: 50) { _ in
                    #expect(throws: Never.self) { try store.update { $0.size += 1 } }
                }
                done.resume()
            }
        }
        #expect(try Store(slot, initial: Measured(size: 0)).value.size == 50)
    }
}

@Test func `whoever shows a value hears that it changed`() async throws {
    try await withFolder { folder in
        let store = try Store(FileSlot(folder.appending(path: "a.json")), initial: new)
        let changes = Mutex(0)
        withObservationTracking {
            _ = store.value
        } onChange: {
            changes.withLock { $0 += 1 }
        }
        try store.set(new)
        #expect(changes.withLock { $0 } == 0)
        try store.set(Named(name: "b"))
        #expect(changes.withLock { $0 } == 1)
    }
}

@Test func `something that may not be there is stored as nothing`() async throws {
    try await withFolder { folder in
        let url = folder.appending(path: "maybe.json")
        for (stored, expected) in [
            (#"{"version":1,"data":{"title":"a"}}"#, Named(name: "a")), (#"{"version":1,"data":null}"#, nil),
            (#"{"version":2,"data":null}"#, nil),
        ] {
            try replace(url, with: Data(stored.utf8))
            #expect(try Store(FileSlot(url), initial: Named?.some(new)).value == expected)
        }
    }
}

@Test func `user defaults hold a value too`() throws {
    let suite = "foundation-\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let slot = DefaultsSlot("name", suite: suite)
    try Store(slot, initial: new).set(Named(name: "b"))
    #expect(try Store(slot, initial: new).value == Named(name: "b"))
    defaults.set("not data", forKey: "name")
    let store = try Store(slot, initial: new)
    #expect(store.value == new)
    #expect(defaults.string(forKey: try #require(store.setAside)) == "not data")
    #expect(defaults.object(forKey: "name") == nil)
}

/// The keychain itself is out of reach here, because it wants an app that is signed.
@Test func `a keychain item stays on this device`() {
    let written = KeychainSlot(service: "service", account: "name").attributes(Data())
    #expect(written[kSecAttrAccessible] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
}

#if os(macOS)
@Test func `a keychain item holds a value too`() throws {
    let service = "foundation-\(UUID().uuidString)"
    let slot = KeychainSlot(service: service, account: "name", isDataProtection: false)
    defer {
        for account in ["name", "name.unreadable-1"] {
            SecItemDelete(
                [
                    kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
                    kSecUseDataProtectionKeychain: false,
                ] as CFDictionary)
        }
    }
    #expect(try slot.read() == nil)
    try Store(slot, initial: new).set(Named(name: "b"))
    try Store(slot, initial: new).set(Named(name: "c"))
    #expect(try Store(slot, initial: new).value == Named(name: "c"))
    try slot.write(Data("not json".utf8))
    let store = try Store(slot, initial: new)
    #expect(store.setAside == "name.unreadable-1")
    #expect(try slot.read() == nil)
    let aside = KeychainSlot(service: service, account: "name.unreadable-1", isDataProtection: false)
    #expect(try aside.read() == Data("not json".utf8))
}

struct CrashCase: Checked {
    static let known: Set = ["letters", "kills"]
    let letters: Int
    let kills: Int
}

private final class Marker {}

/// The program `Helper`, which is built beside the tests.
var helper: String {
    Bundle(for: Marker.self).bundleURL.deletingLastPathComponent().appending(path: "Helper").path
}

@Test(arguments: try cases("state", "crash", CrashCase.self))
func crash(_ one: Case<CrashCase>) async throws {
    let given = one.fields
    try await withFolder { folder in
        let url = folder.appending(path: "state.json")
        for _ in 0..<given.kills {
            let before = inode(url)
            let saver = Program(helper, ["save", url.path, String(given.letters)])
            let task = Task { try await saver.run(within: .seconds(60), limit: 0) }
            let deadline = ContinuousClock.now + .seconds(60)
            while inode(url) == before, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(1))
            }
            try #require(inode(url) != before, "it never saved")
            try await Task.sleep(for: .microseconds(.random(in: 0..<40_000)))
            // Cancelling a program kills it.
            task.cancel()
            #expect(await outcome { try await task.value }.failure?.kind == .cancelled, "it ended by itself")
            let store = try Store(FileSlot(url), initial: new)
            let whole = ["a", "b"].map { String(repeating: $0, count: given.letters) }
            #expect(whole.contains(store.value.name) && store.setAside == nil)
        }
    }
}
#endif

struct ReplaceCase: Checked {
    static let known: Set = ["mode", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let mode: String?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["mode"]
        let mode: String
    }
}

@Test(arguments: try cases("state", "replace", ReplaceCase.self))
func replaces(_ one: Case<ReplaceCase>) async throws {
    let given = one.fields
    try await withFolder { folder in
        let url = folder.appending(path: "a.txt")
        if let mode = given.mode {
            try replace(url, with: Data("old".utf8))
            #expect(chmod(url.path, try #require(mode_t(mode, radix: 8))) == 0)
        }
        try replace(url, with: Data("new".utf8))
        var status = stat()
        #expect(stat(url.path, &status) == 0)
        #expect(String(status.st_mode & 0o777, radix: 8) == given.expect.mode)
        #expect(try Data(contentsOf: url) == Data("new".utf8))
    }
}

@Test func `a stored value is private again after its next save`() async throws {
    try await withFolder { folder in
        let url = folder.appending(path: "a.json")
        let store = try Store(FileSlot(url), initial: new)
        try store.set(Named(name: "b"))
        chmod(url.path, 0o644)
        try store.set(Named(name: "c"))
        var status = stat()
        #expect(stat(url.path, &status) == 0 && status.st_mode & 0o777 == 0o600)
    }
}

struct VersionsCase: Checked {
    static let known: Set = ["found", "newest", "fails", "forgets", "elsewhere", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let found: Int
    let newest: Int
    let fails: Int?
    let forgets: Int?
    let elsewhere: Int?
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["version", "steps", "failure"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let version: Int
        let steps: [Int]
        let failure: ExpectedFailure?
    }
}

@Test(arguments: try cases("state", "versions", VersionsCase.self))
func versions(_ one: Case<VersionsCase>) async throws {
    let given = one.fields
    var (stored, steps, asked) = (given.found, [Int](), 0)
    let failure = await outcome {
        try await bringForward("the library", to: given.newest) {
            stored
        } step: { version in
            asked += 1
            try #require(asked < 100, "it goes on for ever")
            if let elsewhere = given.elsewhere, asked == 1 {
                stored = elsewhere
                throw Failure(.unavailable, "the database is locked")
            }
            if version == given.fails { throw Failure(.refused, "no such table") }
            if version == given.forgets { return }
            stored = version
            steps.append(version)
        }
    }.failure
    expect(failure, given.expect.failure)
    #expect(stored == given.expect.version)
    #expect(steps == given.expect.steps)
}

struct ReconcileCase: Checked {
    static let known: Set = ["wanted", "wantedStored", "actual", "fails", "passes", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let wanted: [String: Int]?
    let wantedStored: String?
    let actual: [String: Int]
    let fails: [String: Int]?
    let passes: Int
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["actual", "pending", "failure", "steps"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let actual: [String: Int]
        let pending: [String]?
        let failure: ExpectedFailure?
        let steps: [String]
    }
}

struct Wanted: Stored {
    static let version = 1
    var items: [String: Int] = [:]
}

private actor Scripted: World {
    private(set) var actual: [String: Int]
    private var fails: [String: Int]
    private(set) var steps: [String] = []

    init(_ actual: [String: Int], fails: [String: Int]) {
        self.actual = actual
        self.fails = fails
    }

    private func step(_ step: String) throws {
        guard let left = fails[step], left > 0 else { return }
        fails[step] = left - 1
        throw Failure(.unavailable, "not now")
    }

    func list() throws -> [String: Int] {
        try step("list")
        return actual
    }

    func apply(_ key: String, _ item: Int) throws {
        steps.append("apply \(key)")
        try step("apply \(key)")
        actual[key] = item
    }

    func remove(_ key: String) throws {
        steps.append("remove \(key)")
        try step("remove \(key)")
        actual[key] = nil
    }
}

@Test(arguments: try cases("state", "reconcile", ReconcileCase.self))
func reconcile(_ one: Case<ReconcileCase>) async throws {
    let given = one.fields
    try await withFolder { folder in
        let slot = FileSlot(folder.appending(path: "wanted.json"))
        if let wanted = given.wanted {
            try Store(slot, initial: Wanted(items: ["not": 0])).set(Wanted(items: wanted))
        } else if let stored = given.wantedStored {
            try slot.write(Data(stored.utf8))
        }
        let world = Scripted(given.actual, fails: given.fails ?? [:])
        var last: (value: [String: Failure]?, failure: Failure?)
        for _ in 0..<given.passes {
            let store = try Store(slot, initial: Wanted())
            last = await outcome { try await store.reconcile(world) { $0.items } }
        }
        expect(last.failure, given.expect.failure)
        #expect(last.value?.keys.sorted() == given.expect.pending)
        #expect(await world.actual == given.expect.actual)
        #expect(await world.steps == given.expect.steps)
    }
}

struct Dated: Stored {
    static let version = 1
    var name: String

    static func step(from _: Int, _: Any) throws -> Any { ["name": Date()] }
}

@Test func `a step that answers something else than JSON is a failure`() async throws {
    try await withFolder { folder in
        let url = folder.appending(path: "dated.json")
        try replace(url, with: Data("{}".utf8))
        let failure = await outcome { try Store(FileSlot(url), initial: Dated(name: "")) }.failure
        #expect(failure?.kind == .broken)
        #expect(try Data(contentsOf: url) == Data("{}".utf8))
    }
}
