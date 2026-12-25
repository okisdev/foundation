import Foundation
import Synchronization

/// What carries the messages of a ``Link``: a WebSocket, a socket, the input and output of a program.
///
/// It knows nothing of what is in a message. The link sees to it that there is one reader and one writer at a time, and gives up on a send that takes too long.
public protocol Wire: Sendable {
    /// The next message, or nothing when the other side has closed it. A message that is too long is a `too_large` failure before all of it was read, and a connection that was cut is `unavailable`.
    func receive() async throws -> String?
    /// Hands a message over, and returns when there is room for the next one.
    func send(_ message: String) async throws
    /// Closes it, and lets go of what it holds. Whatever waits for it ends.
    func close()
}

/// A stream of bytes in both directions, where each message is one line: a socket, two pipes, or the input and output that this process was started with.
public final class LineWire: Wire {
    private let input: Pipe
    private let output: Pipe
    private let arriving: Mutex<Partial>

    /// Takes over the descriptors, which can be one and the same, and closes them in the end.
    ///
    /// - Parameter limit: The longest message to accept, in bytes.
    public init(reading: Int32, writing: Int32, limit: Int) {
        input = Pipe(reader: reading, writer: -1)
        output = Pipe(reader: -1, writer: reading == writing ? fcntl(writing, F_DUPFD_CLOEXEC, 0) : writing)
        arriving = Mutex(Partial(limit: limit, of: "message"))
    }

    /// The input and output that this process was started with, for a program at the other end of `Program.talk`. Nothing else may be printed then.
    public static func standard(limit: Int) -> LineWire {
        LineWire(
            reading: fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 0), writing: fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 0),
            limit: limit)
    }

    public func receive() async throws -> String? {
        while true {
            if let message = try arriving.withLock({ try $0.next() }) { return message }
            let chunk = await input.chunk()
            if chunk.isEmpty { return nil }
            arriving.withLock { $0.add(chunk) }
        }
    }

    public func send(_ message: String) async throws { try await output.hand(Data((message + "\n").utf8)) }

    public func close() {
        input.shut()
        output.shut()
    }
}

/// A WebSocket, where each message is one text message.
///
/// A server that sends the request on to another place is refused, because the request can hold a secret.
public final class WebSocketWire: Wire {
    private let task: URLSessionWebSocketTask
    private let limit: Int
    private let handshake = Handshake()

    /// Begins to connect. The link waits for that, for as long as its opening may take.
    ///
    /// - Parameter limit: The longest message to accept, in bytes.
    public init(_ request: URLRequest, limit: Int, session: URLSession = .shared) {
        task = session.webSocketTask(with: request)
        self.limit = limit
        // The system refuses a message of exactly this size.
        task.maximumMessageSize = limit == .max ? .max : limit + 1
        task.delegate = handshake
        task.resume()
    }

    deinit { close() }

    public func receive() async throws -> String? {
        let message: URLSessionWebSocketTask.Message
        do {
            message = try await task.receive()
        } catch {
            if let refusal = handshake.refusal(task) { throw refusal }
            if (error as NSError).domain == NSPOSIXErrorDomain, (error as NSError).code == Int(EMSGSIZE) {
                throw tooLong()
            }
            if task.closeCode == .messageTooBig {
                throw Failure(.unavailable, "the other side ended it, because a message was longer than it takes")
            }
            if task.closeCode != .invalid { return nil }
            throw error
        }
        guard case .string(let text) = message else { throw Failure(.broken, "it sent something that is no message") }
        if text.utf8.count > limit { throw tooLong() }
        return text
    }

    private func tooLong() -> Failure { Failure(.tooLarge, "the message is larger than \(limit) bytes") }

    public func send(_ message: String) async throws { try await task.send(.string(message)) }

    public func close() { task.cancel(with: .normalClosure, reason: nil) }
}

/// Knows how the server answered to the request for a WebSocket.
private final class Handshake: NSObject, URLSessionWebSocketDelegate {
    private let state = Mutex((isOpen: false, redirect: Failure?.none))

    func urlSession(_: URLSession, webSocketTask _: URLSessionWebSocketTask, didOpenWithProtocol _: String?) {
        state.withLock { $0.isOpen = true }
    }

    func urlSession(
        _: URLSession, task: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        state.withLock { $0.redirect = Failure(redirectTo: request) }
        completionHandler(nil)
        task.cancel()
    }

    /// Why there is no WebSocket, when the server said so.
    func refusal(_ task: URLSessionTask) -> Failure? {
        let (isOpen, redirect) = state.withLock { $0 }
        if let redirect { return redirect }
        guard !isOpen, let response = task.response as? HTTPURLResponse, response.statusCode != 101 else { return nil }
        if response.statusCode >= 300 { return Failure(of: response, "") }
        return Failure(.broken, "it answered \(response.statusCode) and opened no WebSocket")
    }
}
