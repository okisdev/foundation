import Dispatch
import Foundation

/// A log in a file that only its owner can read, for one program. It is two files, so that the older half can go at once.
///
/// ```swift
/// let log = FileLog(folder.appending(path: "app.log"), size: 4_000_000)
/// Log.to(log)
/// ```
///
/// Give a person ``shared()`` to send. It holds nothing that names them.
public final class FileLog: LogPlace {
    private let queue = DispatchQueue(label: "foundation.log")
    private let pages: Pages

    /// - Parameter size: The largest size of both files together, in bytes. When it is reached, the oldest records go.
    public init(_ url: URL, size: Int) {
        precondition(size > 0, "a log needs room")
        pages = Pages(url.path(percentEncoded: false), half: size / 2)
    }

    public func write(_ record: Record) async throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let line = try encoder.encode(record)
        try await onQueue { try $0.write(line) }
    }

    /// Every record that is there, the oldest first. A line that was cut off is left out. Those that still wait are not in it, see ``Log/flush(within:)``.
    public func records() async throws(Failure) -> [Record] {
        do {
            let lines = try await onQueue { try $0.read() }
            return lines.flatMap { $0.split(separator: UInt8(ascii: "\n")) }
                .compactMap { try? JSONDecoder().decode(Record.self, from: $0) }
        } catch {
            throw Failure(error).by(pages.path)
        }
    }

    /// What others may get, one record in each line, see ``Record/shared``.
    public func shared() async throws(Failure) -> String {
        try await records().map { record throws(Failure) in
            String(decoding: try record.shared.bytes(), as: UTF8.self) + "\n"
        }.joined()
    }

    /// The disk can hang, so nothing else waits on its thread.
    private func onQueue<Value: Sendable>(_ step: @escaping @Sendable (Pages) throws -> Value) async throws -> Value {
        try await withCheckedThrowingContinuation { continuation in
            Time.ticker.block(on: queue) { [pages] in continuation.resume(with: Result { try step(pages) }) }
        }
    }
}

/// Both files. Only the queue of the log touches them.
private final class Pages: @unchecked Sendable {
    let path: String
    private var old: String { "\(path).old" }
    private let half: Int
    private var file: Int32 = -1
    private var size = 0
    /// The last line was cut off, by a crash or a full disk.
    private var isTorn = false

    init(_ path: String, half: Int) {
        self.path = path
        self.half = half
    }

    deinit { if file >= 0 { close(file) } }

    func write(_ line: Data) throws {
        guard line.count + 2 <= half else { throw Failure(.tooLarge, "the record is larger than the log") }
        try begin()
        if size + line.count + 2 > half { try turn() }
        let bytes = (isTorn ? Data("\n".utf8) : Data()) + line + Data("\n".utf8)
        // Until it is there completely.
        isTorn = true
        try FileHandle(fileDescriptor: file).write(contentsOf: bytes)
        isTorn = false
        size += bytes.count
    }

    func read() throws -> [Data] {
        try [old, path].map { try FileSlot(URL(filePath: $0)).read() ?? Data() }
    }

    /// Opens the file, also when somebody has deleted it meanwhile, as the system does with caches.
    private func begin() throws {
        var status = stat()
        if file >= 0 {
            if fstat(file, &status) == 0, status.st_nlink > 0 { return }
            leave()
        }
        let folder = URL(filePath: path).deletingLastPathComponent()
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        for one in [old, path] { try shorten(one) }
        file = open(path, O_RDWR | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
        guard file >= 0, fstat(file, &status) == 0 else { throw posix() }
        // Both can be there already, and others could read them.
        guard fchmod(file, 0o600) == 0, chmod(old, 0o600) == 0 || errno == ENOENT else {
            let failure = posix()
            leave()
            throw failure
        }
        size = Int(status.st_size)
        var last: UInt8 = 0
        isTorn = size > 0 && (pread(file, &last, 1, off_t(size - 1)) != 1 || last != UInt8(ascii: "\n"))
    }

    /// Keeps the end of a file from when the log was allowed to be larger.
    private func shorten(_ path: String) throws {
        let url = URL(filePath: path)
        // One byte more, to see whether a line begins right there.
        guard let bytes = try FileSlot(url).read(), bytes.count > half else { return }
        try replace(url, with: Data(bytes.suffix(half + 1).drop { $0 != UInt8(ascii: "\n") }.dropFirst()))
    }

    /// Begins a new file, in place of the older half.
    private func turn() throws {
        leave()
        guard rename(path, old) == 0 else { throw posix() }
        try begin()
    }

    private func leave() {
        if file >= 0 { close(file) }
        file = -1
    }
}
