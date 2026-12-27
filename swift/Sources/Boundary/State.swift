import Foundation
import Observation
import Synchronization

/// A type that can be stored. It states its version, and how older data becomes data of today.
public protocol Stored: Codable, Equatable, Sendable {
    /// Goes up by one whenever older data no longer reads as this type, or means something else.
    static var version: Int { get }

    /// Turns data of `version` into data of the version after it. The data is what `JSONSerialization` makes of it.
    ///
    /// JSON without a version, as an app stored it before it used this type, is version 0.
    static func step(from version: Int, _ data: Any) throws -> Any
}

extension Stored {
    public static func step(from version: Int, _ data: Any) throws -> Any {
        throw Failure(.refused, "there is no step forward from version \(version)")
    }
}

/// Something that may not be there, such as a login. Its data is `null` until it is.
extension Optional: Stored where Wrapped: Stored {
    public static var version: Int { Wrapped.version }

    public static func step(from version: Int, _ data: Any) throws -> Any {
        data is NSNull ? data : try Wrapped.step(from: version, data)
    }
}

/// A place that holds one piece of data and replaces it completely or not at all.
public protocol Slot: Sendable {
    /// Names the place in failures, such as a path.
    var name: String { get }
    /// The data, or nothing when there is none. A place that cannot be read is a failure and never nothing.
    func read() throws -> Data?
    func write(_ data: Data) throws
    /// Moves the data to another name and returns that name.
    func setAside() throws -> String
}

/// One value in one place. It exists only once the place has been read, so nothing can overwrite data it never saw.
///
/// ```swift
/// struct Settings: Stored {
///     static let version = 1
///     var theme = "light"
/// }
///
/// let settings = try Store(FileSlot(url), initial: Settings())
/// try settings.set(Settings(theme: "dark"))
/// ```
///
/// A view of SwiftUI that reads `value` is drawn again when it changes.
public final class Store<Value: Stored>: Sendable, Observable {
    private struct Held {
        var value: Value
        /// What the place held when it was last read or written.
        var seen: Data?
        /// Whether the place holds the value as this version stores it.
        var isCurrent = false
        var setAside: String?
    }

    private let slot: any Slot
    /// Taken for as long as something is saved or read again.
    private let saving = Mutex(())
    /// Taken only for a moment, so that nobody who shows the value waits for the disk.
    private let held: Mutex<Held>
    private let registrar = ObservationRegistrar()

    /// Reads the place. Without data the store holds the `initial` value, and nothing is written yet.
    ///
    /// Data of a newer version is refused. What cannot be read as data is moved aside, see ``setAside``.
    public init(_ slot: any Slot, initial: Value) throws(Failure) {
        self.slot = slot
        do {
            held = Mutex(try Self.open(slot, initial))
        } catch {
            throw Failure(error).by(slot.name)
        }
    }

    private static func open(_ slot: any Slot, _ initial: Value) throws -> Held {
        guard let data = try slot.read() else { return Held(value: initial) }
        guard let (value, isCurrent) = try decode(data) else {
            let aside = try slot.setAside()
            Log.error(
                "state", "what was stored cannot be read and was set aside", private: ["aside": .text(aside)],
                failure: Failure(.broken, "it is not the data of this program").by(slot.name))
            return Held(value: initial, setAside: aside)
        }
        return Held(value: value, seen: data, isCurrent: isCurrent)
    }

    public var value: Value {
        registrar.access(self, keyPath: \.value)
        return held.withLock { $0.value }
    }

    /// Where the old data is, when it could not be read. Tell the person, because it may be the only copy.
    public var setAside: String? { held.withLock { $0.setAside } }

    /// Saves a new value. When that fails, the old one stays, in the place and here.
    ///
    /// It is refused when another program stored something in the meantime. Open the place again to see what.
    public func set(_ value: Value) throws(Failure) { try update { $0 = value } }

    /// Saves what `change` makes of the value that the save before it left, so that of two changes at once none is lost. `change` can read the store, and cannot save anything in it.
    public func update(_ change: (inout Value) throws -> Void) throws(Failure) {
        do {
            // Told outside of the lock, because whoever hears it reads the value.
            let isNews = try saving.withLock { _ in
                let before = held.withLock { $0 }
                var value = before.value
                try change(&value)
                guard let saved = try save(value, after: before) else { return false }
                held.withLock { $0 = saved }
                return before.value != value
            }
            if isNews { registrar.withMutation(of: self, keyPath: \.value) {} }
        } catch {
            throw Failure(error).by(slot.name)
        }
    }

    /// Returns what is held now, or nothing when the value was there already.
    private func save(_ value: Value, after held: Held) throws -> Held? {
        let now = try slot.read()
        if let now, now != held.seen { throw Failure(.refused, "another program stored something else") }
        if now != nil, held.isCurrent, held.value == value { return nil }
        let data = try Self.encode(value)
        guard case let (again, true)? = try Self.decode(data), again == value else {
            throw Failure(.refused, "the value would not read back the same")
        }
        try slot.write(data)
        return Held(value: value, seen: data, isCurrent: true, setAside: held.setAside)
    }

    /// Reads the place again, for a value that other processes change too.
    func reload(initial: Value) throws {
        try saving.withLock { _ in
            var opened = try Self.open(slot, initial)
            held.withLock { held in
                // Nobody may have told the person yet.
                opened.setAside = opened.setAside ?? held.setAside
                held = opened
            }
        }
    }

    /// Makes one pass over the world and does what is missing, removals first. `wanted` picks the items out of the stored value.
    ///
    /// Returns what is still pending and why. Run it at the start of the program, after each change, and again while anything is pending. It is refused until a value was saved, because an empty wish would remove everything.
    public func reconcile<Place: World>(
        _ world: Place, wanted: (Value) -> [String: Place.Item]
    ) async throws(Failure) -> [String: Failure] {
        let (value, isSaved) = held.withLock { ($0.value, $0.seen != nil) }
        guard isSaved else {
            throw Failure(.refused, "nothing was saved here, so nobody knows what is wanted").by(slot.name)
        }
        let wanted = wanted(value)
        let actual: [String: Place.Item]
        do { actual = try await world.list() } catch { throw Failure(error) }
        var pending: [String: Failure] = [:]
        for key in actual.keys.sorted() where wanted[key] == nil {
            do { try await world.remove(key) } catch { pending[key] = Failure(error) }
        }
        for (key, item) in wanted.sorted(by: { $0.key < $1.key }) where actual[key] != item {
            do { try await world.apply(key, item) } catch { pending[key] = Failure(error) }
        }
        return pending
    }

    private struct Envelope: Codable {
        let version: Int
        let data: Value
    }

    private static func encode(_ value: Value) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        do {
            return try encoder.encode(Envelope(version: Value.version, data: value))
        } catch let EncodingError.invalidValue(_, context) {
            throw Failure(.refused, "the value cannot be stored: \(context.debugDescription)")
        }
    }

    /// The value and whether it was stored in this version, or nothing when the bytes are not data at all.
    private static func decode(_ bytes: Data) throws -> (Value, Bool)? {
        guard let json = try? JSONSerialization.jsonObject(with: bytes, options: .fragmentsAllowed) else { return nil }
        var (version, data) = unwrap(json)
        if version > Value.version {
            let reads = "this program reads up to version \(Value.version)"
            throw Failure(.refused, "it was stored as version \(version), and \(reads)")
        }
        if version == Value.version {
            // From the bytes, because a detour could change a number. Data from before there were versions has no envelope.
            let value =
                isEnvelope(json)
                ? try? JSONDecoder().decode(Envelope.self, from: bytes).data
                : try? JSONDecoder().decode(Value.self, from: bytes)
            return value.map { ($0, true) }
        }
        let first = version
        while version < Value.version {
            data = try Value.step(from: version, data)
            version += 1
        }
        // What JSON cannot hold would end the program here instead of throwing. The list lets a single value through.
        guard JSONSerialization.isValidJSONObject([data]) else {
            throw Failure(
                .broken, "its step forward from version \(first) is wrong: it answers something that is not JSON")
        }
        do {
            let bytes = try JSONSerialization.data(withJSONObject: data, options: .fragmentsAllowed)
            return (try JSONDecoder().decode(Value.self, from: bytes), false)
        } catch {
            throw Failure(.broken, "its step forward from version \(first) is wrong: \(error)")
        }
    }

    private static func isEnvelope(_ json: Any) -> Bool {
        guard let fields = json as? [String: Any], fields.count == 2, fields["data"] != nil else { return false }
        return number(fields["version"]) != nil
    }

    /// Takes the data out of its envelope. Anything that is not exactly one is data from before there were versions.
    private static func unwrap(_ json: Any) -> (version: Int, data: Any) {
        guard let fields = json as? [String: Any], let version = number(fields["version"]) else { return (0, json) }
        // What a newer version stores beside the data is unknown here, so its number is enough.
        if version > Value.version { return (version, NSNull()) }
        guard isEnvelope(json), let data = fields["data"] else { return (0, json) }
        return (version, data)
    }

    private static func number(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return Int(exactly: number.doubleValue).flatMap { $0 >= 0 ? $0 : nil }
    }
}

/// The part of the world a program is responsible for: what is there, and how to change it. ``Store/reconcile(_:wanted:)`` makes it what is wanted.
public protocol World {
    /// What is wanted of one item.
    associatedtype Item: Equatable & Sendable

    /// Reads what is there. Ask the world itself, never a memory of earlier passes.
    func list() async throws -> [String: Item]
    /// Adds an item, or changes it to what is wanted.
    func apply(_ key: String, _ item: Item) async throws
    /// Removes an item nobody wants.
    func remove(_ key: String) async throws
}

/// A file that holds one stored value. Only its owner can read it.
public struct FileSlot: Slot {
    private let path: String

    public init(_ url: URL) { path = url.path(percentEncoded: false) }

    public var name: String { path }

    public func read() throws -> Data? {
        let file = open(path, O_RDONLY | O_CLOEXEC)
        guard file >= 0 else {
            if errno == ENOENT { return nil }
            throw posix()
        }
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
        return try handle.readToEnd() ?? Data()
    }

    public func write(_ data: Data) throws { try replace(path, with: data, keepsMode: false) }

    public func setAside() throws -> String {
        let target = try behind(path)
        let aside = freeName(for: target) { name in
            var status = stat()
            return lstat(name, &status) == 0
        }
        guard rename(target, aside) == 0 else { throw posix() }
        return aside
    }
}

/// The first name after this one that nothing has.
func freeName(for name: String, isTaken: (String) throws -> Bool) rethrows -> String {
    var number = 1
    while try isTaken("\(name).unreadable-\(number)") { number += 1 }
    return "\(name).unreadable-\(number)"
}

/// Replaces a file completely or not at all, for a format that is not a ``Store``. It keeps the permissions it had, and a new one can be read by its owner only.
///
/// The bytes go to a new file beside it, reach the disk, and take its name.
public func replace(_ url: URL, with data: Data) throws(Failure) {
    let path = url.path(percentEncoded: false)
    do { try replace(path, with: data, keepsMode: true) } catch { throw Failure(error).by(path) }
}

private func replace(_ path: String, with data: Data, keepsMode: Bool) throws {
    let file = try NewFile(for: path, keepsMode: keepsMode)
    try file.write(data)
    try file.takeName()
}

/// A file beside the one whose place it will take. Unless it took its name, nothing is left of it.
final class NewFile {
    private let target: String
    private let next: String
    private let file: Int32
    private var hasName = false

    init(for path: String, keepsMode: Bool) throws {
        target = try behind(path)
        let folder = Self.folder(of: target)
        try FileManager.default.createDirectory(
            atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        next = "\(target).\(UUID().uuidString).new"
        // It must not exist, so that this never writes into a file of somebody else.
        file = open(next, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard file >= 0 else { throw posix() }
        var old = stat()
        if keepsMode, stat(target, &old) == 0 {
            guard fchmod(file, old.st_mode & 0o777) == 0 else { throw posix() }
        }
    }

    deinit {
        guard file >= 0 else { return }
        close(file)
        if !hasName { unlink(next) }
    }

    private static func folder(of path: String) -> String {
        let folder = (path as NSString).deletingLastPathComponent
        return folder.isEmpty ? "." : folder
    }

    func write(_ data: Data) throws { try FileHandle(fileDescriptor: file).write(contentsOf: data) }

    /// Brings the content to the disk, and puts it in the place of the old one.
    func takeName() throws {
        // `fsync` alone leaves the bytes in the memory of the disk.
        guard fcntl(file, F_FULLFSYNC) == 0 || fsync(file) == 0 else { throw posix() }
        guard rename(next, target) == 0 else { throw posix() }
        hasName = true
        // From here on the new content is in place. Without this, a lost battery can bring the old one back, whole.
        let entry = open(Self.folder(of: target), O_RDONLY | O_CLOEXEC)
        if entry >= 0 {
            fsync(entry)
            close(entry)
        }
    }
}

/// Brings a database forward, one version at a time. A newer one than this program knows is refused and left alone.
///
/// ```swift
/// try await bringForward("the library", to: 3, version: { try db.userVersion() }) { version in
///     try db.transaction { try steps[version]!(db); try db.setUserVersion(version) }
/// }
/// ```
///
/// - Parameters:
///   - newest: The newest version that this program knows.
///   - version: Reads the version of the database, which is 0 for a new one. It is read again before each step, because another process may do the same ones.
///   - step: Brings the database to this version and saves the number, both in one transaction.
public func bringForward(
    _ peer: String, to newest: Int, version: () async throws -> Int, step: (_ version: Int) async throws -> Void
) async throws(Failure) {
    do {
        var found = try await version()
        while found < newest {
            let next = found + 1
            var failure: Failure?
            do { try await step(next) } catch { failure = Failure(error) }
            let now = try await version()
            // A step can fail because another process has done it.
            guard now > found else {
                throw failure ?? Failure(.broken, "the step to version \(next) did not save its number")
            }
            found = now
        }
        if found > newest {
            throw Failure(.refused, "it has version \(found), and this program knows up to version \(newest)")
        }
    } catch {
        throw Failure(error).by(peer)
    }
}

/// The file a link leads to, even when that file does not exist yet.
private func behind(_ path: String) throws -> String {
    // No system follows more of them.
    let mostLinks = 40
    var file = path
    for _ in 0...mostLinks {
        var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
        let count = readlink(file, &buffer, buffer.count)
        guard count >= 0 else {
            // It is there and no link, or it is not there.
            if errno == EINVAL || errno == ENOENT { return file }
            throw posix()
        }
        let next = String(decoding: buffer[..<count].map(UInt8.init(bitPattern:)), as: UTF8.self)
        let folder = (file as NSString).deletingLastPathComponent
        file = next.hasPrefix("/") || folder.isEmpty ? next : "\(folder)/\(next)"
    }
    throw Failure(.refused, "its links lead nowhere")
}
