#if os(macOS)
import Foundation
import Synchronization

/// What every program needs to start, and none of it a secret.
private let basics = ["PATH", "HOME", "USER", "LANG", "TMPDIR"]
/// Enough for every character a reason can hold.
private let lastWords = 8 * 1024

/// A child process that answers and exits. It is a call, and it gets only the variables it was given.
///
/// ```swift
/// let head = try await Program("git", ["rev-parse", "HEAD"]).run(within: .seconds(5), limit: 1024).text()
/// ```
public struct Program: Sendable {
    private let path: String
    private let arguments: [String]
    private let variables: [String: String]
    private let directory: URL?

    /// A program by its path, or by its name in `PATH`.
    ///
    /// - Parameters:
    ///   - grants: Variables of this process to pass on, when they are set.
    ///   - variables: Variables to give it. An app that was not started from a shell has a short `PATH`.
    ///   - directory: The folder to run it in instead of the current one.
    public init(
        _ path: String, _ arguments: [String] = [], grants: [String] = [], variables: [String: String] = [:],
        directory: URL? = nil
    ) {
        self.init(
            path, arguments, grants: grants, variables: variables, directory: directory,
            parent: ProcessInfo.processInfo.environment)
    }

    init(
        _ path: String, _ arguments: [String], grants: [String], variables: [String: String], directory: URL?,
        parent: [String: String]
    ) {
        self.path = path
        self.arguments = arguments
        self.directory = directory
        let granted = parent.filter { basics.contains($0.key) || grants.contains($0.key) }
        self.variables = granted.merging(variables) { $1 }
    }

    /// What a program printed.
    public struct Output: Sendable {
        /// Who printed it, for the failures it gives.
        private let name: String
        /// Its standard output.
        public let data: Data

        fileprivate init(name: String, data: Data) {
            self.name = name
            self.data = data
        }

        /// The output as text, without the line break at its end.
        public func text() throws(Failure) -> String {
            guard var text = String(data: data, encoding: .utf8) else {
                throw Failure(.broken, "its output is not text").by(name)
            }
            while let last = text.last, last.isNewline { text.removeLast() }
            return text
        }
    }

    /// Runs the program to its end `within` this time, and reads at most `limit` bytes of its output.
    ///
    /// Whatever it started ends with it, except for a program that moves into a process group of its own. A status other than zero is a refusal with its error output as the reason.
    public func run(within: Duration, limit: Int) async throws(Failure) -> Output {
        let name = (path as NSString).lastPathComponent
        let data = try await call(name, within: within) { _ in try await once(limit) }
        return Output(name: name, data: data)
    }

    private func once(_ limit: Int) async throws -> Data {
        try Task.checkCancellation()
        // The system would cut a string off there.
        guard !([path] + arguments + Array(variables.values)).contains(where: { $0.utf8.contains(0) }) else {
            throw Failure(.refused, "an argument or a variable holds a zero byte")
        }
        let child = try Child(
            try found(), arguments: [path] + arguments, variables: variables, directory: directory)
        let (status, stdout, stderr) = await withTaskCancellationHandler {
            async let stdout = child.output.read(keeping: .first(limit)) { child.end() }
            async let stderr = child.errors.read(keeping: .last(lastWords)) {}
            return await (child.status.wait(), stdout, stderr)
        } onCancel: {
            child.end()
        }
        if stdout.count > limit { throw tooLarge(limit) }
        try Task.checkCancellation()
        if status == .exited(0) { return stdout }
        if status == .unknown { throw Failure(.broken, "it ended with \(status)") }
        let words = [stderr, stdout].lazy.map(Self.lastOf).first { !$0.isEmpty }
        throw Failure(.refused, words ?? "it ended with \(status)")
    }

    private func found() throws -> String {
        if path.contains("/") { return path }
        for folder in (variables["PATH"] ?? "/usr/bin:/bin").split(separator: ":") {
            let file = "\(folder)/\(path)"
            var status = stat()
            let isFile = stat(file, &status) == 0 && status.st_mode & S_IFMT == S_IFREG
            if isFile, access(file, X_OK) == 0 { return file }
        }
        throw Failure(.refused, "there is no program of that name")
    }

    private static func lastOf(_ output: Data) -> String {
        let words = String(decoding: output.suffix(lastWords), as: UTF8.self)
        return String(words.trimmingCharacters(in: .whitespacesAndNewlines).suffix(Failure.longestReason))
    }
}

/// How a program ended.
private enum Status: Equatable, CustomStringConvertible {
    case exited(Int32)
    case signaled(Int32)
    /// Something else in this process took the answer, or the process ignores `SIGCHLD`.
    case unknown

    init(_ info: siginfo_t) {
        self = info.si_code == CLD_EXITED ? .exited(info.si_status) : .signaled(info.si_status)
    }

    var description: String {
        switch self {
        case .exited(let code): "exit status \(code)"
        case .signaled(let signal): "signal \(signal)"
        case .unknown: "a status that nobody kept"
        }
    }
}

/// A process in a group of its own, and everything it started. `Process` of Foundation has no group that can be ended as a whole.
private final class Child: Sendable {
    let output: Pipe
    let errors: Pipe
    let status = Once<Status>()
    /// The group, until its first process is gone and the number can belong to somebody else.
    private let group: Mutex<pid_t?>

    init(_ file: String, arguments: [String], variables: [String: String], directory: URL?) throws {
        output = try Pipe()
        errors = try Pipe()
        var actions: posix_spawn_file_actions_t?
        try check(posix_spawn_file_actions_init(&actions))
        defer { posix_spawn_file_actions_destroy(&actions) }
        try check(posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0))
        try check(posix_spawn_file_actions_adddup2(&actions, output.writer, STDOUT_FILENO))
        try check(posix_spawn_file_actions_adddup2(&actions, errors.writer, STDERR_FILENO))
        if let directory {
            try check(posix_spawn_file_actions_addchdir_np(&actions, directory.path(percentEncoded: false)))
        }
        var attributes: posix_spawnattr_t?
        try check(posix_spawnattr_init(&attributes))
        defer { posix_spawnattr_destroy(&attributes) }
        // What this process ignores or blocks, the program would ignore or block too.
        var (signals, none) = (sigset_t(), sigset_t())
        sigfillset(&signals)
        sigemptyset(&none)
        try check(posix_spawnattr_setsigdefault(&attributes, &signals))
        try check(posix_spawnattr_setsigmask(&attributes, &none))
        try check(posix_spawnattr_setpgroup(&attributes, 0))
        let flags =
            POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK
        try check(posix_spawnattr_setflags(&attributes, Int16(flags)))

        var process = pid_t()
        try withStrings(arguments) { arguments in
            try withStrings(variables.map { "\($0)=\($1)" }) { variables in
                // swiftlint:disable:next boundary_program - this is the way through
                try check(posix_spawn(&process, file, &actions, &attributes, arguments, variables))
            }
        }
        group = Mutex(process)
        output.closeWriter()
        errors.closeWriter()
        let id = process
        // A thread of its own, because it only waits, and threads that wait would use up a shared pool.
        Thread.detachNewThread { [self] in
            var info = siginfo_t()
            var isKnown = false
            repeat { isKnown = waitid(P_PID, id_t(id), &info, WEXITED | WNOWAIT) == 0 } while !isKnown && errno == EINTR
            // Programs it left behind still hold its output open. When its end is lost, the number of the group can be free again.
            if isKnown { end() }
            group.withLock { $0 = nil }
            while waitpid(id, nil, 0) < 0, errno == EINTR {}
            status.settle(isKnown ? Status(info) : .unknown)
        }
    }

    /// Ends the program and everything it started.
    func end() {
        _ = group.withLock { group in group.map { killpg($0, SIGKILL) } }
    }
}

private func check(_ code: Int32) throws {
    guard code == 0 else { throw posix(code) }
}

private func withStrings<Result>(
    _ strings: [String], _ body: ([UnsafeMutablePointer<CChar>?]) throws -> Result
) rethrows -> Result {
    let copies = strings.map { strdup($0) }
    defer { copies.forEach { free($0) } }
    return try body(copies + [nil])
}

private final class Pipe: Sendable {
    enum Part {
        /// This many bytes and one more, which shows that there were more.
        case first(Int)
        case last(Int)
    }

    let writer: Int32
    private let reader: Int32
    private let isWriterOpen = Mutex(true)

    init() throws {
        var ends: [Int32] = [0, 0]
        guard pipe(&ends) == 0 else { throw posix() }
        for end in ends { _ = fcntl(end, F_SETFD, FD_CLOEXEC) }
        (reader, writer) = (ends[0], ends[1])
    }

    deinit {
        closeWriter()
        close(reader)
    }

    func closeWriter() {
        isWriterOpen.withLock { isOpen in
            if isOpen { close(writer) }
            isOpen = false
        }
    }

    /// Reads until everyone who can write has gone. `onLimit` is called once when there is more than was asked for.
    func read(keeping part: Part, onLimit: @escaping @Sendable () -> Void) async -> Data {
        let done = Once<Data>()
        let kept = Mutex(Data())
        let source = DispatchSource.makeReadSource(fileDescriptor: reader)
        source.setEventHandler { [self] in
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            let count = Darwin.read(reader, &buffer, buffer.count)
            if count < 0, errno == EINTR || errno == EAGAIN { return }
            guard count > 0 else { return source.cancel() }
            let isOver = kept.withLock { kept in
                kept.append(contentsOf: buffer[..<count])
                switch part {
                case .first(let limit): return kept.count > limit
                case .last(let limit):
                    kept = Data(kept.suffix(limit))
                    return false
                }
            }
            if isOver {
                onLimit()
                source.cancel()
            }
        }
        source.setCancelHandler { done.settle(kept.withLock { $0 }) }
        source.activate()
        // A program that moved into another group can hold the pipe open for ever.
        return await withTaskCancellationHandler {
            await done.wait()
        } onCancel: {
            source.cancel()
        }
    }
}
#endif
