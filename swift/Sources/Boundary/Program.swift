#if os(macOS)
import Foundation
import Synchronization

/// What every program needs to start, and none of it a secret.
private let basics = ["PATH", "HOME", "USER", "LANG", "TMPDIR"]
/// How long a program may tidy up once it was asked to end.
private let grace = Duration.seconds(2)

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
    private let input: Data?
    private let accept: Set<Int32>

    /// A program by its path, or by its name in `PATH`.
    ///
    /// - Parameters:
    ///   - grants: Variables of this process to pass on, when they are set.
    ///   - variables: Variables to give it. An app that was not started from a shell has a short `PATH`.
    ///   - directory: The folder to run it in instead of the current one.
    ///   - input: What it can read. Without it, its input is at its end from the start.
    ///   - accept: Statuses besides zero that are answers and no refusals, such as the 1 with which a search says that it found nothing.
    public init(
        _ path: String, _ arguments: [String] = [], grants: [String] = [], variables: [String: String] = [:],
        directory: URL? = nil, input: Data? = nil, accept: Set<Int32> = []
    ) {
        self.init(
            path, arguments, grants: grants, variables: variables, directory: directory, input: input, accept: accept,
            parent: ProcessInfo.processInfo.environment)
    }

    init(
        _ path: String, _ arguments: [String], grants: [String], variables: [String: String], directory: URL?,
        input: Data? = nil, accept: Set<Int32> = [], parent: [String: String]
    ) {
        self.path = path
        self.arguments = arguments
        self.directory = directory
        self.input = input
        self.accept = accept
        let granted = parent.filter { basics.contains($0.key) || grants.contains($0.key) }
        self.variables = granted.merging(variables) { $1 }
    }

    /// What a program printed.
    public struct Output: Sendable {
        /// Who printed it, for the failures it gives.
        private let name: String
        /// How it ended: zero, or one of those it was given to accept.
        public let status: Int32
        /// Its standard output.
        public let data: Data

        fileprivate init(name: String, status: Int32, data: Data) {
            self.name = name
            self.status = status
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
    /// Whatever it started ends with it, except for a program that moves into a process group of its own. One that has to stop is asked to first, and made to 2 seconds later, which the caller does not wait for. A status other than zero is a refusal with its error output as the reason, unless it is one to accept.
    public func run(within: Duration, limit: Int) async throws(Failure) -> Output {
        let (status, data) = try await call(name, within: within) { _ in try await once(limit) }
        return Output(name: name, status: status, data: data)
    }

    /// The lines that the program prints, as they come, for as long as somebody reads. It starts with the loop, and leaving the loop ends it.
    ///
    /// The program waits while nobody takes its lines. When it fails, its lines come first and the ``Failure`` after them. Bytes that are no text are replaced.
    ///
    /// ```swift
    /// for try await line in Program("make").lines(quiet: .seconds(60), limit: 64 * 1024) { print(line) }
    /// ```
    ///
    /// - Parameters:
    ///   - quiet: The longest it may print nothing while somebody waits for a line. With `nil`, only its reader ends it.
    ///   - limit: The longest line, in bytes.
    ///   - errors: Follows the lines of its error output too.
    public func lines(quiet: Duration?, limit: Int, errors: Bool = false) -> Lines {
        Lines(feed: { Feed(name, quiet: quiet, starting: feed) }, limit: limit, errors: errors)
    }

    /// Starts the program, and hands on what it prints and how it ended.
    @Sendable private func feed(_ turns: Queue<Feed.Turn>) throws -> @Sendable () -> Void {
        let child = try start()
        spawn {
            @concurrent func hand(_ pipe: Pipe, _ turn: @Sendable (Data) -> Feed.Turn) async -> Data {
                var words = Data()
                while case let chunk = await pipe.chunk(), !chunk.isEmpty {
                    words = (words + chunk).suffix(lastWords)
                    guard await turns.hand(turn(chunk)) else { break }
                }
                return words
            }
            async let printed = hand(child.output) { .piece($0) }
            async let complained = hand(child.errors) { .complaint($0) }
            let words = [await complained, await printed]
            var failure: Failure?
            do { try judge(await child.status.wait(), words) } catch { failure = Failure(error) }
            await turns.hand(.end(failure, isWhole: true))
        }
        return { child.stop() }
    }

    /// Starts the program for a conversation over its input and output, as the other end of a ``Link``. Letting go of it ends the program.
    ///
    /// Each message is one line. When the program ends with a failure, its error output is the reason.
    ///
    /// ```swift
    /// let helper = try Program(path).talk(limit: 1_000_000)
    /// ```
    ///
    /// - Parameter limit: The longest message to accept, in bytes.
    public func talk(limit: Int) throws(Failure) -> some Wire {
        precondition(input == nil, "a program that is talked to gets its input message by message")
        do { return ProgramWire(try start(isOpen: true), self, limit: limit) } catch { throw Failure(error).by(name) }
    }

    fileprivate var name: String { (path as NSString).lastPathComponent }

    private func once(_ limit: Int) async throws -> (Int32, Data) {
        try Task.checkCancellation()
        let child = try start()
        return try await withTaskCancellationHandler {
            async let complained = child.errors.last()
            var printed = Data()
            while case let chunk = await child.output.chunk(), !chunk.isEmpty {
                printed.append(chunk)
                if printed.count > limit {
                    child.stop()
                    throw tooLarge(limit)
                }
            }
            let words = [await complained, printed.suffix(lastWords)]
            let status = await child.status.wait()
            try Task.checkCancellation()
            return (try judge(status, words), printed)
        } onCancel: {
            child.stop()
        }
    }

    /// - Parameter isOpen: Its input stays open, for what is written later.
    private func start(isOpen: Bool = false) throws -> Child {
        // The system would cut a string off there.
        guard !([path] + arguments + Array(variables.values)).contains(where: { $0.utf8.contains(0) }) else {
            throw Failure(.refused, "an argument or a variable holds a zero byte")
        }
        return try Child(
            try found(), arguments: [path] + arguments, variables: variables, directory: directory, input: input,
            isOpen: isOpen)
    }

    /// The status when it is an answer, and otherwise a refusal in the words of the program.
    @discardableResult
    fileprivate func judge(_ status: Status, _ words: [Data]) throws(Failure) -> Int32 {
        if case .exited(let code) = status, code == 0 || accept.contains(code) { return code }
        if status == .unknown { throw Failure(.broken, "it ended with \(status)") }
        throw Failure(.refused, words.lazy.map(Self.lastOf).first { !$0.isEmpty } ?? "it ended with \(status)")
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

/// The two ends of a program that is talked to.
private final class ProgramWire: Wire {
    private let child: Child
    private let program: Program
    private let arriving: Mutex<Partial>
    private let complained = Once<Data>()

    init(_ child: Child, _ program: Program, limit: Int) {
        self.child = child
        self.program = program
        arriving = Mutex(Partial(limit: limit, of: "message"))
        // Somebody has to read them, or the program stops at a full pipe.
        spawn { [complained] in complained.settle(await child.errors.last()) }
    }

    deinit { close() }

    func receive() async throws -> String? {
        while true {
            if let message = try arriving.withLock({ try $0.next() }) { return message }
            let chunk = await child.output.chunk()
            if chunk.isEmpty { break }
            arriving.withLock { $0.add(chunk) }
        }
        let status = await child.status.wait()
        do {
            try program.judge(status, [await complained.wait()])
        } catch {
            // It did not refuse a question. It is gone, and can be started again.
            throw Failure(.unavailable, error.reason)
        }
        return nil
    }

    func send(_ message: String) async throws { try await child.input?.hand(Data((message + "\n").utf8)) }

    func close() {
        child.input?.cut()
        child.stop()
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
    private struct Group {
        /// Nothing once its programs are gone, because the number can belong to somebody else then.
        var number: pid_t?
        var isStopping = false
    }

    let output: Pipe
    let errors: Pipe
    /// Its input, when that is written to while it runs.
    let input: Pipe?
    let status = Once<Status>()
    private let group: Mutex<Group>

    init(
        _ file: String, arguments: [String], variables: [String: String], directory: URL?, input: Data?,
        isOpen: Bool
    ) throws {
        output = try Pipe()
        errors = try Pipe()
        let given = input != nil || isOpen ? try Pipe() : nil
        self.input = isOpen ? given : nil
        var actions: posix_spawn_file_actions_t?
        try check(posix_spawn_file_actions_init(&actions))
        defer { posix_spawn_file_actions_destroy(&actions) }
        if let given {
            try check(posix_spawn_file_actions_adddup2(&actions, given.reader, STDIN_FILENO))
        } else {
            try check(posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0))
        }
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
        group = Mutex(Group(number: process))
        output.closeWriter()
        errors.closeWriter()
        given?.closeReader()
        if let input { given?.write(input) }
        let id = process
        endWithThisProcess
        groups.withLock { _ = $0.insert(id) }
        // A thread of its own, because it only waits, and threads that wait would use up a shared pool.
        Thread.detachNewThread { [self] in
            var info = siginfo_t()
            var isKnown = false
            repeat { isKnown = waitid(P_PID, id_t(id), &info, WEXITED | WNOWAIT) == 0 } while !isKnown && errno == EINTR
            let isStopping = group.withLock { group in
                // When its end is lost, the number of the group can be free again.
                if isKnown, group.isStopping { return true }
                // Programs it left behind still hold its output open.
                if isKnown { killpg(id, SIGKILL) }
                forget(&group)
                return false
            }
            while waitpid(id, nil, 0) < 0, errno == EINTR {}
            given?.cut()
            status.settle(isKnown ? Status(info) : .unknown)
            if isStopping { seeItEnd(id) }
        }
    }

    /// The number belongs to the group for as long as one program is left in it. The system itself can hold on to one, and nothing ends that.
    private func seeItEnd(_ id: pid_t) {
        let last = ContinuousClock.now + grace * 2
        while killpg(id, 0) == 0, ContinuousClock.now < last { usleep(20_000) }
        group.withLock { forget(&$0) }
        output.cut()
        errors.cut()
    }

    private func forget(_ group: inout Group) {
        if let number = group.number { groups.withLock { _ = $0.remove(number) } }
        group.number = nil
    }

    /// Asks everything that runs to end, and sees to it that it does. Nobody has to wait for that.
    ///
    /// Somebody reads its output meanwhile, because a program that says goodbye into a pipe that is closed or full never gets to tidy up.
    func stop() {
        let isNew = group.withLock { group in
            guard let number = group.number, !group.isStopping else { return false }
            group.isStopping = true
            return killpg(number, SIGTERM) == 0
        }
        if isNew {
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(Int(grace.milliseconds))) { [self] in
                _ = group.withLock { group in group.number.map { killpg($0, SIGKILL) } }
            }
        }
        output.cut()
        errors.cut()
        status.settle(.unknown)
        if isNew {
            output.drain()
            errors.drain()
            // They can be gone already, and then nobody else ends that.
            if group.withLock({ $0.number == nil }) {
                output.cut()
                errors.cut()
            }
        }
    }
}

/// Every group with a program in it. Nobody is left to force one when this process ends.
private let groups = Mutex<Set<pid_t>>([])
private let endWithThisProcess: Void = {
    atexit {
        // A thread that holds it does not run any more.
        _ = groups.withLockIfAvailable { groups in groups.forEach { killpg($0, SIGKILL) } }
    }
}()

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
#endif
