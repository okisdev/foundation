import Foundation
import Synchronization

/// Enough for every character a reason can hold.
let lastWords = 8 * 1024

/// Two ends of something that bytes go through.
final class Pipe: Sendable {
    private struct State {
        var isReaderOpen = true
        var isWriterOpen = true
        /// Ends what waits for the pipe now.
        var cancel: (@Sendable () -> Void)?
        var isCut = false
        /// How much the system still looks at for this pipe.
        var uses = 0
        var isClosing = false
    }

    let reader: Int32
    let writer: Int32
    private let state = Mutex(State())

    init() throws {
        var ends: [Int32] = [0, 0]
        guard pipe(&ends) == 0 else { throw posix() }
        for end in ends { _ = fcntl(end, F_SETFD, FD_CLOEXEC) }
        (reader, writer) = (ends[0], ends[1])
    }

    /// Takes over two ends that are open already.
    init(reader: Int32, writer: Int32) {
        (self.reader, self.writer) = (reader, writer)
    }

    deinit {
        closeReader()
        closeWriter()
    }

    func closeReader() {
        state.withLock { state in
            if state.isReaderOpen, reader >= 0 { close(reader) }
            state.isReaderOpen = false
        }
    }

    func closeWriter() {
        state.withLock { state in
            if state.isWriterOpen, writer >= 0 { close(writer) }
            state.isWriterOpen = false
        }
    }

    /// Ends whatever waits for it, now and later. A program that moved into another group can hold it open for ever.
    func cut() {
        let cancel = state.withLock { state in
            state.isCut = true
            return state.cancel
        }
        cancel?()
    }

    /// Cuts it and closes both ends, as soon as the system does not look at them any more.
    func shut() {
        cut()
        let isFree = state.withLock { state in
            state.isClosing = true
            return state.uses == 0
        }
        if isFree { closeBoth() }
    }

    private func closeBoth() {
        closeReader()
        closeWriter()
    }

    /// Returns whether the ends are still there, and keeps them until `endUse`.
    private func beginUse() -> Bool {
        state.withLock { state in
            if !state.isClosing { state.uses += 1 }
            return !state.isClosing
        }
    }

    private func endUse() {
        let isFree = state.withLock { state in
            state.uses -= 1
            return state.isClosing && state.uses == 0
        }
        if isFree { closeBoth() }
    }

    /// Remembers how to end something that has just begun to wait.
    private func waits(cancel: @escaping @Sendable () -> Void) {
        let isCut = state.withLock { state in
            state.cancel = cancel
            return state.isCut
        }
        if isCut { cancel() }
    }

    /// The next piece, and an empty one once everyone who can write has gone. The other side waits while nobody asks.
    func chunk() async -> Data {
        guard beginUse() else { return Data() }
        let done = Once<Data>()
        let found = Mutex(Data())
        let source = DispatchSource.makeReadSource(fileDescriptor: reader)
        source.setEventHandler { [self] in
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            let count = Darwin.read(reader, &buffer, buffer.count)
            if count < 0, errno == EINTR || errno == EAGAIN { return }
            if count > 0 { found.withLock { $0 = Data(buffer[..<count]) } }
            source.cancel()
        }
        source.setCancelHandler { [self] in
            endUse()
            done.settle(found.withLock { $0 })
        }
        source.activate()
        waits { source.cancel() }
        return await withTaskCancellationHandler {
            await done.wait()
        } onCancel: {
            source.cancel()
        }
    }

    /// Reads and throws away, until everyone who can write has gone or it is cut again.
    func drain() {
        let source = DispatchSource.makeReadSource(fileDescriptor: reader)
        source.setEventHandler { [self] in
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            let count = Darwin.read(reader, &buffer, buffer.count)
            if count == 0 || count < 0 && errno != EINTR && errno != EAGAIN { source.cancel() }
        }
        source.activate()
        state.withLock { $0.cancel = { source.cancel() } }
    }

    /// Reads to the end and keeps only the last part, where a program says why it gave up.
    func last() async -> Data {
        var kept = Data()
        while case let chunk = await chunk(), !chunk.isEmpty { kept = (kept + chunk).suffix(lastWords) }
        return kept
    }

    /// Hands all of it over as fast as the other side takes it, and leaves the pipe open for more.
    func hand(_ data: Data) async throws {
        prepareToWrite()
        var rest = data[...]
        while !rest.isEmpty {
            try Task.checkCancellation()
            if state.withLock({ $0.isCut }) { throw Failure(.unavailable, "it is closed") }
            guard beginUse() else { throw Failure(.unavailable, "it is closed") }
            let (count, code) = rest.withUnsafeBytes { (Darwin.write(writer, $0.baseAddress, $0.count), errno) }
            endUse()
            if count >= 0 {
                rest = rest.dropFirst(count)
            } else if code == EAGAIN {
                await room()
            } else if code != EINTR {
                throw posix(code)
            }
        }
    }

    /// Waits until the other side has taken something, or the pipe is cut.
    private func room() async {
        guard beginUse() else { return }
        let done = Once<Void>()
        let source = DispatchSource.makeWriteSource(fileDescriptor: writer)
        source.setEventHandler { source.cancel() }
        source.setCancelHandler { [self] in
            endUse()
            done.settle(())
        }
        source.activate()
        waits { source.cancel() }
        await withTaskCancellationHandler {
            await done.wait()
        } onCancel: {
            source.cancel()
        }
    }

    private func prepareToWrite() {
        _ = fcntl(writer, F_SETFL, fcntl(writer, F_GETFL) | O_NONBLOCK)
        // Otherwise the system ends this process when nobody reads any more.
        _ = fcntl(writer, F_SETNOSIGPIPE, 1)
    }

    /// Hands all of it over as fast as the other side takes it, and then closes the pipe. The other side may stop before that.
    func write(_ data: Data) {
        prepareToWrite()
        let rest = Mutex(data[...])
        let source = DispatchSource.makeWriteSource(fileDescriptor: writer)
        source.setEventHandler { [self] in
            let isOver = rest.withLock { rest in
                let count = rest.withUnsafeBytes { Darwin.write(writer, $0.baseAddress, $0.count) }
                if count < 0 { return errno != EINTR && errno != EAGAIN }
                rest = rest.dropFirst(count)
                return rest.isEmpty
            }
            if isOver { source.cancel() }
        }
        source.setCancelHandler { [self] in closeWriter() }
        source.activate()
        waits { source.cancel() }
    }
}
