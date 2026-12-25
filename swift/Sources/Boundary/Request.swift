import Foundation
import Synchronization

/// Enough for every character a reason can hold.
private let longestRefusal = 8 * 1024
private let longestWaitForWords = Duration.seconds(1)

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
public func request(
    _ request: URLRequest,
    within: Duration,
    limit: Int,
    attempts: Int = 1,
    accept: Set<Int> = [],
    session: URLSession = .shared
) async throws(Failure) -> Answer {
    precondition(attempts == 1 || request.httpBodyStream == nil, "a stream can be sent only once")
    var bounded = request
    // The system counts only the time between two pieces of the answer. The call has the deadline.
    bounded.timeoutInterval = .greatestFiniteMagnitude
    let prepared = bounded
    let host = request.url?.host() ?? "the server"
    return try await call(host, within: within, attempts: attempts) { attempt in
        let exchange = Exchange(limit: limit, accept: accept, words: min(longestWaitForWords, attempt.remaining / 2))
        // swiftlint:disable:next boundary_request - this is the way through
        let task = session.dataTask(with: prepared)
        task.delegate = exchange
        let (response, body) = try await withTaskCancellationHandler {
            task.resume()
            return try await exchange.outcome.wait().get()
        } onCancel: {
            task.cancel()
        }
        return Answer(response, body, from: host)
    }
}

/// Collects one answer, and lets go of it as soon as it is known what it comes to.
private final class Exchange: NSObject, URLSessionDataDelegate {
    let outcome = Once<Result<(HTTPURLResponse, Data), Failure>>()
    private let limit: Int
    private let accept: Set<Int>
    private let words: Duration
    private let received = Mutex((response: HTTPURLResponse?.none, body: Data()))

    init(limit: Int, accept: Set<Int>, words: Duration) {
        self.limit = limit
        self.accept = accept
        self.words = words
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
        }
        return .allow
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let (size, isRefusal) = received.withLock { received in
            received.body.append(data)
            return (received.body.count, received.response.map { isRefusal($0.statusCode) } ?? false)
        }
        if isRefusal, size >= longestRefusal {
            refuse()
            dataTask.cancel()
        } else if !isRefusal, size > limit {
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
        } else if let response {
            outcome.settle(.success((response, body)))
        } else {
            outcome.settle(.failure(Failure(.broken, "there was no answer")))
        }
    }

    @discardableResult
    private func refuse() -> Bool {
        let (response, body) = received.withLock { $0 }
        guard let response else { return false }
        let status = response.statusCode
        let words = String(decoding: body.prefix(longestRefusal), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let name = HTTPURLResponse.localizedString(forStatusCode: status)
        let reason = ["\(status) \(name)", words].filter { !$0.isEmpty }.joined(separator: ": ")
        let isPassing = status >= 500 || [408, 425, 429].contains(status)
        let wait = response.value(forHTTPHeaderField: "Retry-After").flatMap(Self.wait)
        return outcome.settle(.failure(Failure(isPassing ? .unavailable : .refused, reason, retryAfter: wait)))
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
