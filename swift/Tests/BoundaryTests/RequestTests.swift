import CryptoKit
import Foundation
import Network
import Synchronization
import Testing

@testable import Boundary

/// A server that answers each request with the pieces that its path stands for, one every so often.
final class Server: Sendable {
    private let listener: NWListener
    let requests = Counter()
    let open = Counter()

    /// The pieces, and the pause before each. Without an end the connection stays open.
    typealias Script = @Sendable (_ path: String, _ number: Int) -> (pieces: [String], every: Duration, ends: Bool)

    init(_ script: @escaping Script) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
        let queue = DispatchQueue(label: "server")
        let ready = Once<Void>()
        listener.stateUpdateHandler = { if $0 == .ready { ready.settle(()) } }
        listener.newConnectionHandler = { [requests, open] connection in
            open.add(1)
            connection.stateUpdateHandler = { state in
                switch state {
                case .cancelled: open.add(-1)
                case .failed: connection.cancel()
                default: break
                }
            }
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, _, _ in
                let path = String(decoding: data ?? Data(), as: UTF8.self).split(separator: " ").dropFirst().first ?? ""
                let (pieces, every, ends) = script(String(path), requests.add(1))
                // Nothing more is asked, so this is how the server hears that the client has gone.
                connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in connection.cancel() }
                _ = Task {
                    for piece in pieces {
                        try await Task.sleep(for: every)
                        connection.send(content: Data(piece.utf8), completion: .contentProcessed { _ in })
                    }
                    if ends {
                        connection.send(
                            content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
                    }
                }
            }
        }
        listener.start(queue: queue)
        await ready.wait()
    }

    deinit { listener.cancel() }

    func url(_ path: String) -> URLRequest {
        URLRequest(url: URL(string: "http://127.0.0.1:\(listener.port!.rawValue)\(path)")!)
    }

    func isLeftAlone() async throws -> Bool {
        let deadline = ContinuousClock.now + .seconds(60)
        while open.value > 0, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        return open.value == 0
    }
}

func head(_ status: String, _ headers: String = "") -> String {
    // Without a type, the system holds an answer back until it has seen enough of it to guess one.
    "HTTP/1.1 \(status)\r\n\(headers)Content-Type: application/json\r\nConnection: close\r\n\r\n"
}

@Test func `an answer has its status, its headers and its body`() async throws {
    let server = try await Server { _, _ in ([head("200 OK", "X-Color: red\r\n"), #"{"name":"#, #""a"}"#], .zero, true)
    }
    let answer = try await request(server.url("/"), within: .seconds(60), limit: 100)
    #expect(answer.status == 200)
    #expect(answer.header("x-color") == "red")
    #expect(try answer.text() == #"{"name":"a"}"#)
    #expect(try answer.json([String: String].self) == ["name": "a"])
    let failure = await outcome { try answer.json([Int].self) }.failure
    #expect(failure?.kind == .broken)
    #expect(failure?.peer == "127.0.0.1")
}

@Test func `an answer that drips ends at the deadline, and so does its connection`() async throws {
    let server = try await Server { _, _ in
        ([head("200 OK")] + Array(repeating: "x", count: 1000), .milliseconds(20), true)
    }
    let started = ContinuousClock.now
    let failure = await outcome { try await request(server.url("/"), within: .milliseconds(300), limit: 10_000) }
        .failure
    #expect(failure?.kind == .timeout)
    #expect(started.duration(to: .now) < .seconds(10))
    #expect(try await server.isLeftAlone())
}

@Test func `an answer past the limit is let go of`() async throws {
    let server = try await Server { _, _ in ([head("200 OK"), String(repeating: "x", count: 101)], .zero, false) }
    let failure = await outcome { try await request(server.url("/"), within: .seconds(60), limit: 100) }.failure
    #expect(failure?.kind == .tooLarge)
    #expect(try await server.isLeftAlone())
}

@Test func `a refusal keeps its words, also when it never ends`() async throws {
    let server = try await Server { path, _ in
        ([head("404 Not Found"), "tag latest does not exist"], .zero, path == "/ends")
    }
    for path in ["/ends", "/hangs"] {
        let failure = await outcome { try await request(server.url(path), within: .seconds(60), limit: 5) }.failure
        #expect(failure?.kind == .refused)
        #expect(failure?.reason.contains("404") == true)
        #expect(failure?.reason.contains("tag latest does not exist") == true)
    }
    let long = try await Server { _, _ in
        ([head("400 Bad Request"), String(repeating: "x", count: 50_000)], .zero, false)
    }
    let failure = await outcome { try await request(long.url("/"), within: .seconds(60), limit: 5) }.failure
    #expect(failure?.kind == .refused)
    #expect(failure?.reason.count == 2000)
}

@Test func `a status that is accepted is an answer`() async throws {
    let server = try await Server { _, _ in ([head("404 Not Found"), "no"], .zero, true) }
    let answer = try await request(server.url("/"), within: .seconds(60), limit: 100, accept: [404])
    #expect(answer.status == 404)
    #expect(try answer.text() == "no")
}

@Test func `a server that is busy is asked again, and only when that is safe`() async throws {
    let server = try await Server { _, number in
        number % 2 == 1
            ? ([head("503 Busy", "Retry-After: 0\r\n"), "busy"], .zero, true) : ([head("200 OK"), "ok"], .zero, true)
    }
    #expect(
        await outcome { try await request(server.url("/"), within: .seconds(60), limit: 9) }.failure?.kind
            == .unavailable)
    #expect(server.requests.value == 1)
    _ = try await request(server.url("/"), within: .seconds(60), limit: 9)
    #expect(try await request(server.url("/"), within: .seconds(60), limit: 9, attempts: 2).text() == "ok")
    #expect(server.requests.value == 4)
}

@Test func `a wait that the server names is kept, as seconds and as a date`() async throws {
    let date = "Fri, 01 Jan 2100 00:00:00 GMT"
    let server = try await Server { path, _ in
        ([head("429 Slow Down", "Retry-After: \(path == "/date" ? date : "70")\r\n")], .zero, true)
    }
    let seconds = await outcome { try await request(server.url("/"), within: .seconds(60), limit: 9, attempts: 3) }
        .failure
    #expect(seconds?.retryAfter == .seconds(70))
    #expect(seconds?.attempts == 1)
    let later = await outcome { try await request(server.url("/date"), within: .seconds(60), limit: 9) }.failure
    #expect(try #require(later?.retryAfter) > .seconds(86_400 * 365))
}

@Test func `nobody at the other end is unavailable`() async throws {
    var server: Server? = try await Server { _, _ in ([], .zero, true) }
    let url = try #require(server).url("/")
    server = nil
    let failure = await outcome { try await request(url, within: .seconds(60), limit: 9) }.failure
    #expect(failure?.kind == .unavailable)
    #expect(failure?.peer == "127.0.0.1")
}

@Test func `a request ends when its caller goes away`() async throws {
    let server = try await Server { _, _ in ([head("200 OK")], .zero, false) }
    let url = server.url("/")
    let task = Task { try await request(url, within: .seconds(60), limit: 9) }
    while server.requests.value == 0 { try await Task.sleep(for: .milliseconds(5)) }
    task.cancel()
    #expect(await outcome { try await task.value }.failure?.kind == .cancelled)
    #expect(try await server.isLeftAlone())
}

struct RedirectCase: Checked {
    static let known: Set = ["redirects", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let redirects: String
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["answer", "failure", "reached"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        let answer: String?
        let failure: ExpectedFailure?
        let reached: Bool
    }
}

@Test(arguments: try cases("call", "redirect", RedirectCase.self))
func redirect(_ one: Case<RedirectCase>) async throws {
    let given = one.fields
    let other = try await Server { _, _ in ([head("200 OK"), "moved here"], .zero, true) }
    let port = try #require(other.url("/").url?.port)
    let server = try await Server { _, _ in
        ([head("302 Found", "Location: http://elsewhere.localhost:\(port)/\r\n")], .zero, true)
    }
    let redirects = try #require(["follow": Redirects.follow, "refuse": .refuse][given.redirects])
    let (answer, failure) = await outcome {
        try await request(server.url("/"), within: .seconds(60), limit: 100, redirects: redirects).text()
    }
    #expect(answer == given.expect.answer)
    expect(failure, given.expect.failure)
    #expect((other.requests.value > 0) == given.expect.reached)
}

@Test func `a refusal says whether the person may not see it, or asked too often`() async throws {
    let server = try await Server { path, _ in ([head("\(path.dropFirst()) No")], .zero, true) }
    for (status, isDenied, isBusy) in [(401, true, false), (403, true, false), (404, false, false), (429, false, true)]
    {
        let failure = await outcome { try await request(server.url("/\(status)"), within: .seconds(60), limit: 9) }
            .failure
        #expect(failure?.isDenied == isDenied)
        #expect(failure?.isBusy == isBusy)
    }
}

@Test func `a failure never holds a secret of the request`() async throws {
    var server: Server? = try await Server { _, _ in ([head("400 No")], .zero, true) }
    let port = try #require(server?.url("/").url?.port)
    var asked = URLRequest(url: try #require(URL(string: "http://user:hunter2@127.0.0.1:\(port)/")))
    asked.setValue("hunter2\n", forHTTPHeaderField: "X-Key")
    let request = asked
    for isThere in [true, false] {
        if !isThere { server = nil }
        let failure = await outcome { try await Boundary.request(request, within: .seconds(60), limit: 9) }.failure
        #expect(failure != nil)
        #expect(!String(reflecting: failure).contains("hunter2"))
    }
}

@Test func `the lines of an answer come as they are sent`() async throws {
    let server = try await Server { path, _ in
        path == "/no"
            ? ([head("404 Not Found"), "no such log"], .zero, false)
            : ([head("200 OK"), "one\nt", "wo\n", "three\n"], .milliseconds(20), path == "/ends")
    }
    var read: [String] = []
    for try await line in requestLines(server.url("/ends"), quiet: .seconds(60), limit: 100) { read.append(line) }
    #expect(read == ["one", "two", "three"])
    read = []
    let failure = await outcome {
        for try await line in requestLines(server.url("/"), quiet: .milliseconds(500), limit: 100) { read.append(line) }
    }.failure
    #expect(read == ["one", "two", "three"])
    #expect(failure == Failure(.timeout, "it was silent for 500 ms").by("127.0.0.1"))
    for try await line in requestLines(server.url("/"), quiet: nil, limit: 100) where line == "two" { break }
    let refused = await outcome {
        for try await _ in requestLines(server.url("/no"), quiet: .seconds(60), limit: 100) {}
    }.failure
    #expect(refused?.kind == .refused)
    #expect(refused?.reason.contains("no such log") == true)
    #expect(try await server.isLeftAlone())
}

/// Sends 500 MB in lines of 100 kB as fast as the system takes them, which `NWConnection` does not tell.
private func flood(_ sent: Counter) throws -> URLRequest {
    let listener = socket(AF_INET, SOCK_STREAM, 0)
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var size = socklen_t(MemoryLayout<sockaddr_in>.size)
    let isOpen = withUnsafeMutablePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { address in
            bind(listener, address, size) == 0 && listen(listener, 1) == 0 && getsockname(listener, address, &size) == 0
        }
    }
    guard listener >= 0, isOpen else { throw posix() }
    Thread.detachNewThread {
        let connection = accept(listener, nil, nil)
        close(listener)
        defer { close(connection) }
        _ = fcntl(connection, F_SETNOSIGPIPE, 1)
        var request = [UInt8](repeating: 0, count: 65_536)
        _ = recv(connection, &request, request.count, 0)
        let line = Array((String(repeating: "x", count: 99_999) + "\n").utf8)
        for piece in [Array(head("200 OK").utf8)] + Array(repeating: line, count: 5000) {
            var rest = piece[...]
            while !rest.isEmpty {
                let count = rest.withUnsafeBytes { send(connection, $0.baseAddress, $0.count, 0) }
                guard count > 0 else { return }
                rest = rest.dropFirst(count)
            }
            sent.add(1)
        }
    }
    return URLRequest(url: try #require(URL(string: "http://127.0.0.1:\(UInt16(bigEndian: address.sin_port))/")))
}

@Test func `a server waits while nobody takes the lines`() async throws {
    let sent = Counter()
    for try await line in requestLines(try flood(sent), quiet: .seconds(60), limit: 100_000) {
        #expect(line.utf8.count == 99_999)
        // Time enough for all of it to arrive.
        try await Task.sleep(for: .seconds(1))
        #expect(sent.value < 2500, "\(sent.value)")
        break
    }
}

@Test func `a download arrives whole, or nothing changes`() async throws {
    let content = String(repeating: "0123456789", count: 100_000)
    let server = try await Server { path, _ in
        switch path {
        case "/whole": ([head("200 OK", "Content-Length: \(content.count)\r\n"), content], .zero, true)
        case "/cut": ([head("200 OK", "Content-Length: 2000000\r\n"), content], .zero, true)
        default: ([head("404 Not Found"), "no such file"], .zero, true)
        }
    }
    let digest = SHA256.hash(data: Data(content.utf8)).map { String(format: "%02X", $0) }.joined()
    try await withFolder { folder in
        let url = folder.appending(path: "file")
        @concurrent func load(_ path: String) async -> Failure? {
            await outcome {
                try await download(
                    server.url(path), to: url, quiet: .seconds(60), limit: 1_000_000, sha256: digest)
            }.failure
        }
        #expect(await load("/none")?.kind == .refused)
        #expect(!FileManager.default.fileExists(atPath: url.path))
        #expect(await load("/whole") == nil)
        #expect(await load("/cut")?.kind == .unavailable)
        let (found, left) = (
            try Data(contentsOf: url), try FileManager.default.contentsOfDirectory(atPath: folder.path)
        )
        #expect(found == Data(content.utf8))
        #expect(left == ["file"])
    }
}
