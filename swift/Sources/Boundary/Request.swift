import Foundation
import Synchronization

/// Enough for every character a reason can hold.
private let longestRefusal = 8 * 1024
private let longestWaitForWords = Duration.seconds(1)
/// How much can arrive before the server has to wait, in bytes.
private let mostUnread = 1024 * 1024
/// The system does not always stand still when it is told to. Then the answer ends, because nobody knows how much more would fill the memory.
private let mostHeld = 64 * 1024 * 1024

/// What an HTTP service answered.
public struct Answer: Sendable {
    public let status: Int
    public let body: Data
    private let host: String
    private let response: HTTPURLResponse

    fileprivate init(_ response: HTTPURLResponse, _ body: Data, from host: String) {
        self.response = response
        self.host = host
        status = response.statusCode
        self.body = body
    }

    /// The value of a header, whatever the case of its name.
    public func header(_ name: String) -> String? { response.value(forHTTPHeaderField: name) }

    public func text() throws(Failure) -> String {
        guard let text = String(data: body, encoding: .utf8) else {
            throw Failure(.broken, "the answer is not text").by(host)
        }
        return text
    }

    /// The body as this type.
    public func json<Value: Decodable>(
        _ type: Value.Type = Value.self, decoder: JSONDecoder = JSONDecoder()
    ) throws(Failure) -> Value {
        do {
            return try decoder.decode(type, from: body)
        } catch {
            throw Failure(.broken, "the answer makes no sense: \(error)").by(host)
        }
    }
}

/// Makes one HTTP request. The deadline covers the body too, and a status from 400 on is a ``Failure`` with the body as its reason.
///
/// ```swift
/// let answer = try await request(URLRequest(url: url), within: .seconds(5), limit: 100_000, attempts: 3)
/// ```
///
/// - Parameters:
///   - limit: The largest answer to accept, in bytes.
///   - attempts: Says that the request is safe to send this many times in all.
///   - accept: Statuses from 400 on that are answers and not failures, such as 404 for something that may not exist.
///   - redirects: What to do when the server names another place. A request that carries a secret refuses that.
///   - pace: What it shares with the other requests to the same account.
public func request(
    _ request: URLRequest,
    within: Duration,
    limit: Int,
    attempts: Int = 1,
    accept: Set<Int> = [],
    redirects: Redirects = .follow,
    pace: Pace? = nil,
    session: URLSession = .shared
) async throws(Failure) -> Answer {
    precondition(attempts == 1 || request.httpBodyStream == nil, "a stream can be sent only once")
    let host = request.url?.host() ?? "the server"
    return try await call(host, within: within, attempts: attempts, pace: pace) { attempt in
        let words = min(longestWaitForWords, attempt.remaining / 2)
        let exchange = Exchange(limit: limit, accept: accept, words: words, redirects: redirects)
        let task = exchange.prepare(request, session)
        let (response, body) = try await withTaskCancellationHandler {
            task.resume()
            return try await exchange.outcome.wait().get()
        } onCancel: {
            task.cancel()
        }
        return Answer(response, body, from: host)
    }
}

/// What to do when a server answers with the address of another place.
public enum Redirects: Sendable {
    /// Sends the same request there, with everything in it.
    case follow
    /// Takes it for a refusal, and sends nothing there.
    case refuse
}

/// The lines of an answer that goes on, as they come, for as long as somebody reads. The request is sent when the loop begins, and leaving the loop ends it.
///
/// The server waits while nobody takes its lines. When the connection is cut, the lines come first and the ``Failure`` after them. A status from 400 on is a failure with the body as its reason.
///
/// ```swift
/// for try await line in requestLines(URLRequest(url: events), quiet: .seconds(60), limit: 64 * 1024) { … }
/// ```
///
/// - Parameters:
///   - quiet: The longest silence while somebody waits for a line, also for the first one. With `nil`, only the reader ends it.
///   - limit: The longest line, in bytes.
public func requestLines(
    _ request: URLRequest, quiet: Duration?, limit: Int, accept: Set<Int> = [], redirects: Redirects = .follow,
    session: URLSession = .shared
) -> Lines {
    let host = request.url?.host() ?? "the server"
    let feed: @Sendable () -> Feed = {
        Feed(host, quiet: quiet) { hand in
            try await receive(request, accept: accept, redirects: redirects, session: session, hand)
        }
    }
    return Lines(feed: feed, limit: limit)
}

/// Makes one request and hands on the body as it arrives, until that answers `false`.
func receive(
    _ request: URLRequest, accept: Set<Int>, redirects: Redirects, session: URLSession,
    _ hand: @Sendable (Data) async -> Bool
) async throws {
    let inlet = Inlet()
    let exchange = Exchange(
        limit: .max, accept: accept, words: longestWaitForWords, redirects: redirects, inlet: inlet)
    let task = exchange.prepare(request, session)
    defer { task.cancel() }
    try await withTaskCancellationHandler {
        task.resume()
        _ = try await exchange.outcome.wait().get()
        while let piece = try await inlet.take() { guard await hand(piece) else { return } }
    } onCancel: {
        task.cancel()
        exchange.outcome.settle(.failure(Failure(.cancelled, "the caller went away")))
        inlet.finish(Failure(.cancelled, "the caller went away"))
    }
}

/// Holds what has arrived until somebody takes it, and lets the server wait meanwhile.
private final class Inlet: Sendable {
    private struct State {
        var arrived = Data()
        /// The request, while it stands still.
        var paused: URLSessionTask?
        /// How much there was when it was last told to stand still.
        var told = 0
        var isOver = false
        var failure: Failure?
        var news = Once<Void>()
    }

    private let state = Mutex(State())

    func put(_ data: Data, _ task: URLSessionTask) {
        let news = state.withLock { state in
            if state.isOver { return state.news }
            state.arrived.append(data)
            if state.arrived.count > mostHeld {
                let reason = "it sends more than anybody takes"
                (state.isOver, state.failure) = (true, Failure(.unavailable, reason))
                task.cancel()
            } else if state.arrived.count - state.told > mostUnread {
                // Said again when more comes, because the system can lose a pause that begins right after another one ended.
                state.told = state.arrived.count
                state.paused?.resume()
                state.paused = task
                task.suspend()
            }
            return state.news
        }
        news.settle(())
    }

    func finish(_ failure: Failure?) {
        let news = state.withLock { state in
            if !state.isOver { (state.isOver, state.failure) = (true, failure) }
            return state.news
        }
        news.settle(())
    }

    /// Everything that has arrived since the last time, or nothing at the end.
    func take() async throws -> Data? {
        while true {
            let (piece, news) = try state.withLock { state -> (Data?, Once<Void>?) in
                if !state.arrived.isEmpty {
                    defer {
                        (state.arrived, state.told) = (Data(), 0)
                        state.news = Once()
                        state.paused?.resume()
                        state.paused = nil
                    }
                    return (state.arrived, nil)
                }
                if let failure = state.failure { throw failure }
                return (nil, state.isOver ? nil : state.news)
            }
            guard let news else { return piece }
            await news.wait()
        }
    }
}

/// Collects one answer, and lets go of it as soon as it is known what it comes to.
private final class Exchange: NSObject, URLSessionDataDelegate {
    let outcome = Once<Result<(HTTPURLResponse, Data), Failure>>()
    private let limit: Int
    private let accept: Set<Int>
    private let words: Duration
    private let redirects: Redirects
    /// Where the body goes when it is not collected.
    private let inlet: Inlet?
    private let received = Mutex((response: HTTPURLResponse?.none, body: Data()))

    init(limit: Int, accept: Set<Int>, words: Duration, redirects: Redirects, inlet: Inlet? = nil) {
        self.redirects = redirects
        self.inlet = inlet
        self.limit = limit
        self.accept = accept
        self.words = words
    }

    func prepare(_ request: URLRequest, _ session: URLSession) -> URLSessionDataTask {
        var bounded = request
        // The system counts only the time between two pieces of the answer. The caller has the deadline.
        bounded.timeoutInterval = .greatestFiniteMagnitude
        // swiftlint:disable:next boundary_request - this is the way through
        let task = session.dataTask(with: bounded)
        task.delegate = self
        return task
    }

    func urlSession(
        _: URLSession, task: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        if redirects == .follow { return completionHandler(request) }
        outcome.settle(.failure(Failure(redirectTo: request)))
        task.cancel()
        completionHandler(nil)
    }

    private func isRefusal(_ status: Int) -> Bool { status >= 400 && !accept.contains(status) }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async
        -> URLSession.ResponseDisposition
    {
        guard let response = response as? HTTPURLResponse else {
            outcome.settle(.failure(Failure(.broken, "the answer is not HTTP")))
            return .cancel
        }
        received.withLock { $0.response = response }
        if isRefusal(response.statusCode) {
            // The status is the answer. Words that are slow to come do not hold it up.
            spawn { [self] in
                try? await Time.sleep(words)
                if refuse() { dataTask.cancel() }
            }
        } else if inlet != nil {
            outcome.settle(.success((response, Data())))
        }
        return .allow
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if let inlet, received.withLock({ $0.response.map { !isRefusal($0.statusCode) } ?? false }) {
            return inlet.put(data, dataTask)
        }
        let (size, refused) = received.withLock { received in
            received.body.append(data)
            return (received.body.count, received.response.map { isRefusal($0.statusCode) } ?? false)
        }
        if refused, size >= longestRefusal {
            refuse()
            dataTask.cancel()
        } else if !refused, size > limit {
            outcome.settle(.failure(tooLarge(limit)))
            dataTask.cancel()
        }
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let (response, body) = received.withLock { $0 }
        if let response, isRefusal(response.statusCode) {
            refuse()
        } else if let error {
            outcome.settle(.failure(Failure(error)))
            inlet?.finish(Failure(error))
        } else if let response {
            outcome.settle(.success((response, body)))
            inlet?.finish(nil)
        } else {
            outcome.settle(.failure(Failure(.broken, "there was no answer")))
        }
    }

    @discardableResult
    private func refuse() -> Bool {
        let (response, body) = received.withLock { $0 }
        guard let response else { return false }
        let words = String(decoding: body.prefix(longestRefusal), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return outcome.settle(.failure(Failure(of: response, words)))
    }
}

extension Failure {
    /// What a server means by an answer that is a refusal.
    init(of response: HTTPURLResponse, _ words: String) {
        let status = response.statusCode
        let name = HTTPURLResponse.localizedString(forStatusCode: status)
        // A service that uses this package says it in a way that a program can read.
        let told = try? JSON(reading: Data(words.utf8))["failure"]?.decode(Failure.self)
        let reason = ["\(status) \(name)", told?.reason ?? words].filter { !$0.isEmpty }.joined(separator: ": ")
        let isPassing = status >= 500 || [408, 425, 429].contains(status)
        let wait = response.value(forHTTPHeaderField: "Retry-After").flatMap(Self.wait)
        let about: About? = status == 401 || status == 403 ? .denied : status == 429 ? .busy : nil
        self.init(
            isPassing ? .unavailable : .refused, reason, about: about, retryAfter: wait)
        self = coded(told?.code).named(told?.id)
    }

    /// An answer that names another place.
    init(redirectTo request: URLRequest) {
        self.init(.refused, "it sends the request on to \(request.url?.host() ?? "another place")")
    }

    /// `Retry-After` holds seconds or a date.
    private static func wait(_ header: String) -> Duration? {
        if let seconds = Int(header) { return seconds >= 0 ? .seconds(min(seconds, 86_400 * 365)) : nil }
        let dates = DateFormatter()
        dates.locale = Locale(identifier: "en_US_POSIX")
        dates.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return dates.date(from: header).map { .seconds(max(0, $0.timeIntervalSinceNow)) }
    }
}
