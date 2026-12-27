import Foundation
import Network
import Synchronization
import Testing

@testable import Boundary

struct LinkCase: Checked {
    static let known: Set = [
        "versions", "quiet", "limit", "within", "peer", "catchUp", "answers", "do", "at", "expect",
    ]
    let versions: Set<Int>
    let quiet: Int
    let limit: Int
    let within: Int
    let peer: [JSON]
    let catchUp: JSON?
    let answers: JSON?
    let `do`: [JSON]?
    let at: Int
    let expect: JSON
}

extension JSON {
    /// Its fields, when it has no others than these.
    fileprivate func fields(_ known: Set<String>) throws -> [String: JSON] {
        guard case .object(let fields) = self else { throw UnknownField(name: "\(self)") }
        for name in fields.keys where !known.contains(name) { throw UnknownField(name: name) }
        return fields
    }

    fileprivate var int: Int? { if case .integer(let number) = self { Int(number) } else { nil } }
    fileprivate var list: [JSON]? { if case .array(let list) = self { list } else { nil } }
    fileprivate var ints: [Int]? { list?.compactMap(\.int) }
}

/// Plays the peer of a case, and notes what it hears.
private final class ScriptedWire: Wire {
    let sent = Mutex<[JSON]>([])
    private let steps: [JSON]
    private let state: Mutex<(next: Int, partial: Partial, isGone: Bool)>

    init(_ steps: [JSON], limit: Int) {
        self.steps = steps
        state = Mutex((0, Partial(limit: limit, of: "message"), false))
    }

    func receive() async throws -> String? {
        while true {
            if let message = try state.withLock({ try $0.partial.next() }) { return message }
            let index = state.withLock { state in
                state.next += 1
                return state.next - 1
            }
            guard index < steps.count else {
                try await Time.sleep(.seconds(86_400 * 365))
                return nil
            }
            let step = try steps[index].fields(["at", "message", "text", "closed", "cut"])
            try await Time.sleep(.milliseconds(try #require(step["at"]?.int)) - Time.now)
            if step["closed"] == true || step["cut"] == true {
                state.withLock { $0.isGone = true }
                if step["closed"] == true { return nil }
                throw Failure(.unavailable, "the connection was cut")
            }
            var text = ""
            if case .string(let raw)? = step["text"] { text = raw }
            if let message = step["message"] {
                text = String(decoding: try JSONEncoder().encode(message), as: UTF8.self)
            }
            state.withLock { [text] in $0.partial.add(Data((text + "\n").utf8)) }
        }
    }

    func send(_ message: String) async throws {
        if state.withLock({ $0.isGone }) { throw Failure(.unavailable, "the connection was cut") }
        let message = try JSONDecoder().decode(JSON.self, from: Data(message.utf8))
        sent.withLock { $0.append(message) }
    }

    func close() {}
}

private struct Crash: LocalizedError {
    let errorDescription: String?
}

@Test(arguments: try cases("link", "link", LinkCase.self))
func link(_ one: Case<LinkCase>) async throws {
    let given = one.fields
    try await Simulation.run { simulation in
        let wire = ScriptedWire(given.peer, limit: given.limit)
        let news = Mutex<[JSON]>([])
        let isStopped = Counter()
        /// A link that cannot catch up is never handed out.
        let agreed = Mutex(Int?.none)
        let answers = try given.answers?.fields(["with", "failure", "crash", "after"])

        let opening = Task(executorPreference: simulation) {
            try await Link(
                "peer", over: wire, versions: given.versions, within: .milliseconds(given.within),
                quiet: .milliseconds(given.quiet),
                catchUp: given.catchUp.map { question in
                    { @Sendable link in
                        agreed.withLock { $0 = link.version }
                        let now = try await link.ask(question, within: .seconds(60))
                        news.withLock { $0.append(now) }
                    }
                },
                answer: answers.map { answers in
                    { @Sendable _ in
                        do {
                            try await Time.sleep(.milliseconds(answers["after"]?.int ?? 0))
                        } catch {
                            isStopped.add(1)
                            throw error
                        }
                        if let failure = answers["failure"], case .string(let reason)? = failure["reason"],
                            let kind = try failure["kind"]?.decode(Failure.Kind.self)
                        {
                            throw Failure(kind, reason, about: try failure["about"]?.decode())
                        }
                        if case .string(let words)? = answers["crash"] { throw Crash(errorDescription: words) }
                        return try #require(answers["with"])
                    }
                }, news: { item in news.withLock { $0.append(item) } })
        }
        let ending = Mutex((Failure?, Duration)?.none)
        Task(executorPreference: simulation) {
            let failure = await outcome { try await opening.value.ended() }.failure
            ending.withLock { $0 = (failure, simulation.now) }
        }
        let doing = try (given.do ?? []).map { step in
            let step = try step.fields(["at", "ask", "within", "tell", "close"])
            return Task(executorPreference: simulation) { () -> (JSON?, Failure?, Duration)? in
                let start = Duration.milliseconds(try #require(step["at"]?.int))
                try await simulation.sleep(until: start)
                let link = try await opening.value
                if let question = step["ask"] {
                    let within = Duration.milliseconds(try #require(step["within"]?.int))
                    let (answer, failure) = await outcome { try await link.ask(question, within: within) }
                    return (answer, failure, simulation.now - start)
                }
                if let item = step["tell"] {
                    try await link.tell(item, within: .seconds(1))
                } else {
                    try #require(step["close"] == true)
                    await link.close()
                }
                return nil
            }
        }
        try await simulation.sleep(until: .milliseconds(given.at))

        let expected = try given.expect.fields([
            "version", "answers", "news", "sent", "signs", "stopped", "ended",
        ])
        let said = wire.sent.withLock { $0 }
        #expect(said.filter { $0["alive"] == nil } == expected["sent"]?.list)
        if let signs = expected["signs"]?.ints {
            #expect((signs[0]...signs[1]).contains(said.count { $0["alive"] == true }))
        }
        #expect(news.withLock { $0 } == expected["news"]?.list)
        if let stopped = expected["stopped"] { #expect((isStopped.value > 0) == (stopped == true)) }
        let ended = ending.withLock { $0 }
        #expect((ended != nil) == (expected["ended"] != nil))
        if let ended, let expected = try expected["ended"]?.fields(["at", "failure"]) {
            expect(ended.0, try expected["failure"]?.decode(ExpectedFailure.self))
            expect(ended.1, expected["at"]?.ints)
        }
        if ending.withLock({ $0 == nil }) || agreed.withLock({ $0 == nil }) {
            if let link = await outcome({ try await opening.value }).value { agreed.withLock { $0 = link.version } }
        }
        #expect(agreed.withLock { $0 } == expected["version"]?.int)
        var results: [(JSON?, Failure?, Duration)] = []
        for task in doing { if let result = try await task.value { results.append(result) } }
        let asked = try #require(expected["answers"]?.list)
        #expect(results.count == asked.count)
        for (result, one) in zip(results, asked) {
            let one = try one.fields(["answer", "failure", "took"])
            #expect(result.0 == one["answer"])
            expect(result.1, try one["failure"]?.decode(ExpectedFailure.self))
            expect(result.2, one["took"]?.ints)
        }
    }
}

/// Two ends of one socket.
private func pair(limit: Int = 1_000_000) throws -> (LineWire, LineWire) {
    var ends: [Int32] = [0, 0]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &ends) == 0 else { throw posix() }
    return (
        LineWire(reading: ends[0], writing: ends[0], limit: limit),
        LineWire(reading: ends[1], writing: ends[1], limit: limit)
    )
}

private func open(
    _ wire: any Wire, versions: Set<Int> = [1], quiet: Duration = .seconds(60),
    answer: (@Sendable (JSON) async throws -> JSON)? = nil, news: (@Sendable (JSON) async throws -> Void)? = nil,
    run: Worker.Run? = nil
) async throws -> Link {
    try await Link(
        "peer", over: wire, versions: versions, within: .seconds(60), quiet: quiet, catchUp: nil, answer: answer,
        news: news, run: run)
}

@Test func `two ends of a socket talk, also about something large`() async throws {
    let (one, other) = try pair()
    async let far = open(other, versions: [1, 2], answer: { $0 })
    let near = try await open(one, versions: [2, 3])
    let answering = try await far
    #expect(near.version == 2 && answering.version == 2)
    let large = JSON.string(String(repeating: "🙂é\n", count: 60_000))
    #expect(try await near.ask(large, within: .seconds(60)) == large)
    await near.close()
    let failure = await outcome { try await answering.ended() }.failure
    #expect(failure?.kind == .unavailable)
    #expect(failure?.reason.contains("it was closed") == true)
}

@Test func `a link that nobody holds any more ends`() async throws {
    let (one, other) = try pair()
    async let far = open(other)
    var near: Link? = try await open(one)
    #expect(near != nil)
    let left = try await far
    near = nil
    #expect(await outcome { try await left.ended() }.failure?.kind == .unavailable)
}

@Test func `a peer that reads nothing ends the link, and holds up nobody for ever`() async throws {
    let (one, other) = try pair()
    // It says hello and gives signs of life, and never takes anything.
    try await other.send(#"{"hello":{"versions":[1],"quiet":60000}}"#)
    let near = try await open(one, quiet: .seconds(5))
    // swiftlint:disable:next boundary_work - it ends with the test
    let signs = Task {
        while !Task.isCancelled {
            try? await other.send(#"{"alive":true}"#); try await Task.sleep(for: .milliseconds(100))
        }
    }
    defer { signs.cancel() }
    let large = JSON.string(String(repeating: "x", count: 500_000))
    let failure = await outcome {
        for _ in 0..<2000 { try await near.tell(large, within: .seconds(60)) }
        try await near.ended()
    }.failure
    #expect(failure?.kind == .unavailable)
    #expect(failure?.reason.contains("does not take") == true)
}

@Test func `a peer that asks without end and takes no answer ends the link`() async throws {
    let (one, other) = try pair()
    try await other.send(#"{"hello":{"versions":[1],"quiet":60000}}"#)
    let near = try await open(one)
    let asking = Task {
        // Large numbers, so that the answers fill the socket sooner.
        for id in 0..<200_000 { try await other.send(#"{"id":\#(9_000_000_000_000_000 + id),"ask":1}"#) }
    }
    defer { asking.cancel() }
    let failure = await outcome { try await near.ended() }.failure
    #expect(failure?.kind == .unavailable)
    #expect(failure?.reason.contains("does not take the answers") == true)
}

/// Takes nothing until it is told to.
private final class HeldWire: Wire {
    let sent = Mutex<[String]>([])
    let arriving = Queue<String>("arriving", capacity: 9)
    let gate = Once<Void>()
    private let asked = Counter()

    func receive() async throws -> String? {
        if asked.add(1) == 1 { return #"{"hello":{"versions":[1],"quiet":1e30}}"# }
        return await arriving.take()
    }

    func send(_ message: String) async throws {
        let isFirst = sent.withLock { sent in
            sent.append(message)
            return sent.count == 1
        }
        if !isFirst { await gate.wait() }
    }

    func close() { gate.settle(()) }
}

@Test func `what nobody waits for any more is not sent`() async throws {
    try await Simulation.run { simulation in
        let wire = HeldWire()
        let link = try await Link(
            "peer", over: wire, versions: [1], within: .seconds(1), quiet: .seconds(60), catchUp: nil, answer: nil,
            news: nil)
        // It is on its way, and everything after it waits for its turn.
        async let first: Void = link.tell("first", within: .seconds(30))
        try await simulation.sleep(.milliseconds(10))
        let asked = await outcome { try await link.ask("a", within: .seconds(1)) }.failure
        let told = await outcome { try await link.tell("b", within: .seconds(1)) }.failure
        #expect(asked?.kind == .timeout && told?.kind == .timeout)
        wire.gate.settle(())
        try await first
        try await link.tell("last", within: .seconds(1))
        #expect(wire.sent.withLock { $0.dropFirst() } == [#"{"news":"first"}"#, #"{"news":"last"}"#])
    }
}

@Test func `an answer that waits for its turn is not sent when its question is withdrawn`() async throws {
    try await Simulation.run { simulation in
        let wire = HeldWire()
        let link = try await Link(
            "peer", over: wire, versions: [1], within: .seconds(1), quiet: .seconds(60), catchUp: nil,
            answer: { $0 }, news: nil)
        async let first: Void = link.tell("first", within: .seconds(30))
        try await simulation.sleep(.milliseconds(10))
        for message in [#"{"id":1,"ask":"a"}"#, #"{"id":2,"ask":"b"}"#, #"{"id":1,"cancel":true}"#] {
            #expect(wire.arriving.offer(message))
            try await simulation.sleep(.milliseconds(10))
        }
        wire.gate.settle(())
        try await first
        try await link.tell("last", within: .seconds(1))
        let sent = try wire.sent.withLock { $0 }.map { try JSONDecoder().decode(JSON.self, from: Data($0.utf8)) }
        #expect(sent.dropFirst() == [["news": "first"], ["id": 2, "answer": "b"], ["news": "last"]])
    }
}

@Test func `a hundred refusals can wait, and no more`() async throws {
    try await Simulation.run { simulation in
        let wire = HeldWire()
        let link = try await open(wire)
        let ending = Task(executorPreference: simulation) { await outcome { try await link.ended() }.failure }
        // One is on its way, and a hundred wait.
        for id in 1...101 {
            #expect(wire.arriving.offer(#"{"id":\#(id),"ask":1}"#))
            try await simulation.sleep(.milliseconds(1))
        }
        await #expect(throws: Failure.self) { try await link.tell("still open", within: .milliseconds(10)) }
        #expect(wire.arriving.offer(#"{"id":102,"ask":1}"#))
        let start = simulation.now
        #expect(await ending.value?.kind == .unavailable)
        #expect(simulation.now == start)
    }
}

@Test func `a side that sends too much hears why the link ended`() async throws {
    let (one, other) = try pair(limit: 1000)
    async let far = open(other)
    let near = try await open(one)
    let held = try await far
    try await near.tell(.string(String(repeating: "x", count: 5000)), within: .seconds(60))
    #expect(await outcome { try await held.ended() }.failure?.kind == .tooLarge)
    let failure = await outcome { try await near.ended() }.failure
    #expect(failure?.reason.contains("the message is larger than 1000 bytes") == true)
}

@Test func `work that opens a link comes back after it was cut, and hears its signs`() async throws {
    try await Simulation.run { simulation in
        let hello: JSON = ["hello": ["versions": [1], "quiet": 30_000]]
        let opened = Counter()
        let worker = work("test", quiet: .seconds(2), restarts: .max) { run in
            let start = Time.now.milliseconds
            let first = opened.add(1) == 1
            let steps: [JSON] = (0..<10).map {
                ["at": .integer(start + $0 * 1000), "message": $0 == 0 ? hello : ["alive": true]]
            }
            let wire = ScriptedWire(steps + (first ? [["at": .integer(start + 9500), "cut": true]] : []), limit: 1000)
            let link = try await open(wire, run: run)
            try await link.ended()
        }
        try await simulation.sleep(.milliseconds(15_000))
        #expect(opened.value == 2)
        #expect(worker.status == .running(restarts: 1))
        await worker.stop(within: .seconds(1))
    }
}

@Test func `a link is handed out once it has caught up`() async throws {
    try await Simulation.run { _ in
        let hello: JSON = ["at": 0, "message": ["hello": ["versions": [1], "quiet": 30_000]]]
        let answered: JSON = ["at": 500, "message": ["id": 1, "answer": 7]]
        let caught = Mutex(JSON?.none)
        _ = try await Link(
            "peer", over: ScriptedWire([hello, answered], limit: 1000), versions: [1], within: .seconds(1),
            quiet: .seconds(60),
            catchUp: { link in
                let now = try await link.ask("now", within: .seconds(9))
                caught.withLock { $0 = now }
            }, answer: nil, news: nil)
        #expect(caught.withLock { $0 } == 7)
        let failure = await outcome {
            try await Link(
                "peer", over: ScriptedWire([hello], limit: 1000), versions: [1], within: .seconds(1),
                quiet: .seconds(60), catchUp: { _ in throw Failure(.refused, "no such list") }, answer: nil, news: nil)
        }.failure
        #expect(failure?.kind == .refused)
        #expect(failure?.reason == "it could not catch up: no such list")
    }
}

@Test func `news that still waits when the link ends is not heard`() async throws {
    try await Simulation.run { simulation in
        var steps: [JSON] = [["at": 0, "message": ["hello": ["versions": [1], "quiet": 30_000]]]]
        steps += (1...20).map { ["at": 10, "message": ["news": .integer($0)]] }
        let heard = Mutex<[JSON]>([])
        let link = try await open(
            ScriptedWire(steps + [["at": 50, "closed": true]], limit: 1000),
            news: { item in
                heard.withLock { $0.append(item) }
                // One that does not notice that it was cancelled.
                await spawn { try? await Time.sleep(.milliseconds(100)) }.value
            })
        #expect(await outcome { try await link.ended() }.failure?.kind == .unavailable)
        try await simulation.sleep(.seconds(10))
        #expect(heard.withLock { $0 } == [1])
    }
}

@Test func `a message that is nested too deeply is refused before anything goes into it`() async throws {
    func nested(_ depth: Int) -> String {
        String(repeating: "[", count: depth) + String(repeating: "]", count: depth)
    }
    #expect(await outcome { try JSON(reading: Data(nested(100).utf8)) }.failure == nil)
    for depth in [101, 450, 200_000] {
        #expect(await outcome { try JSON(reading: Data(nested(depth).utf8)) }.failure?.kind == .refused)
    }
    // Brackets in a string are none.
    let text = "\"" + String(repeating: "[\\\"", count: 500) + "\""
    #expect(try JSON(reading: Data(text.utf8)) == .string(String(repeating: "[\"", count: 500)))
    var deep: JSON = []
    for _ in 0..<200 { deep = [deep] }
    for value in [deep, .number(.infinity)] {
        let failure = await outcome { () -> Data in try value.bytes() }.failure
        #expect(failure?.kind == .refused)
    }
    let encoding = await outcome { () -> JSON in try JSON([deep]) }.failure
    #expect(encoding?.kind == .refused)

    let (one, other) = try pair()
    async let far = open(other)
    let near = try await open(one)
    let held = try await far
    try await other.send(#"{"news":"# + nested(450) + "}")
    #expect(await outcome { try await near.ended() }.failure?.kind == .broken)
    _ = held
}

@Test func `JSON reads and writes what it means`() throws {
    let text = #"{"a":[1,-2.5,1.0,true,false,null,"é/🙂",9007199254740993,1e300]}"#
    let value: JSON = [
        "a": [1, -2.5, 1, true, false, nil, "é/🙂", 9_007_199_254_740_993, 1e300]
    ]
    #expect(try JSON(reading: Data(text.utf8)) == value)
    #expect(try JSON(reading: value.bytes()) == value)
    let fields = try value.decode([String: JSON].self)
    #expect(fields["a"] == value["a"])
    let large = Data(("[" + String(repeating: "{},", count: 300_000) + "{}]").utf8)
    let clock = ContinuousClock()
    // The decoder of Codable takes many times as long.
    let took = try clock.measure { _ = try JSON(reading: large) }
    let decoded = try clock.measure { _ = try JSONDecoder().decode(JSON.self, from: large) }
    #expect(took < decoded / 2, "\(took) and \(decoded)")
}

@Test func `a wire that is closed is closed for the other side too, also while somebody holds it`() async throws {
    let (one, other) = try pair()
    let waiting = Task { try await one.receive() }
    try await Task.sleep(for: .milliseconds(50))
    one.close()
    #expect(try await waiting.value == nil)
    #expect(try await other.receive() == nil)
    #expect(await outcome { try await one.send("a") }.failure?.kind == .unavailable)
    #expect(try await one.receive() == nil)
}

@Test func `a limit that is the largest number there is works`() async throws {
    let request = URLRequest(url: try #require(URL(string: "ws://127.0.0.1:1/")))
    #expect(await outcome { try await open(WebSocketWire(request, limit: .max)) }.failure?.kind == .unavailable)
}

@Test func `a server that opens no WebSocket says why, and gets no secret for another host`() async throws {
    let other = try await Server { _, _ in ([head("200 OK")], .zero, true) }
    let port = try #require(other.url("/").url?.port)
    let server = try await Server { path, _ in
        switch path {
        case "/moved": ([head("302 Found", "Location: http://elsewhere.localhost:\(port)/\r\n")], .zero, true)
        case "/busy": ([head("429 Slow Down", "Retry-After: 70\r\n")], .zero, true)
        case "/away": ([head("503 Busy")], .zero, true)
        case "/denied": ([head("401 No")], .zero, true)
        default: ([head("404 Not Found")], .zero, true)
        }
    }
    func failure(_ path: String) async throws -> Failure? {
        var request = server.url(path)
        request.setValue("secret", forHTTPHeaderField: "X-Key")
        let port = try #require(request.url?.port)
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)\(path)"))
        request.url = url
        return await outcome { try await open(WebSocketWire(request, limit: 1000)) }.failure
    }
    let moved = try await failure("/moved")
    #expect(moved?.kind == .refused)
    #expect(moved?.reason.contains("elsewhere.localhost") == true)
    #expect(other.requests.value == 0)
    let busy = try await failure("/busy")
    #expect(busy?.kind == .unavailable && busy?.about == .busy && busy?.retryAfter == .seconds(70))
    #expect(try await failure("/away")?.kind == .unavailable)
    let denied = try await failure("/denied")
    #expect(denied?.kind == .refused && denied?.about == .denied)
    let none = try await failure("/none")
    #expect(none?.kind == .refused)
    #expect(none?.reason.contains("404") == true)
}

/// The other end of a WebSocket, as a service has it.
private final class SocketWire: Wire {
    private let connection: NWConnection
    init(_ connection: NWConnection) { self.connection = connection }

    func receive() async throws -> String? {
        try await withCheckedThrowingContinuation { next in
            connection.receiveMessage { data, _, _, error in
                if let error { return next.resume(throwing: error) }
                next.resume(returning: data.map { String(decoding: $0, as: UTF8.self) })
            }
        }
    }

    func send(_ message: String) async throws {
        let context = NWConnection.ContentContext(
            identifier: "text", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        connection.send(content: Data(message.utf8), contentContext: context, completion: .idempotent)
    }

    /// Says that a message was too long for it.
    func refuse() {
        let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
        metadata.closeCode = .protocolCode(.messageTooBig)
        let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
        connection.send(content: Data(), contentContext: context, completion: .idempotent)
    }

    func close() { connection.cancel() }
}

@Test func `a WebSocket carries a link`() async throws {
    let parameters = NWParameters.tcp
    parameters.requiredInterfaceType = .loopback
    parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
    let listener = try NWListener(using: parameters)
    defer { listener.cancel() }
    let (ready, connected) = (Once<Void>(), Queue<SocketWire>("connections", capacity: 9))
    listener.stateUpdateHandler = { if $0 == .ready { ready.settle(()) } }
    listener.newConnectionHandler = { connection in
        connection.start(queue: .global())
        _ = connected.offer(SocketWire(connection))
    }
    listener.start(queue: .global())
    await ready.wait()
    let url = try #require(URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)/"))
    let opening = Task { try await open(WebSocketWire(URLRequest(url: url), limit: 1000)) }
    let far = try await open(#require(await connected.take()), answer: { $0 })
    let near = try await opening.value
    #expect(try await near.ask(["a": [1, 2.5, nil]], within: .seconds(60)) == ["a": [1, 2.5, nil]])
    // One message past the limit.
    try await far.tell(.string(String(repeating: "x", count: 5000)), within: .seconds(60))
    let failure = await outcome { try await near.ended() }.failure
    #expect(failure?.kind == .tooLarge, "\(String(describing: failure))")

    let again = Task { try await open(WebSocketWire(URLRequest(url: url), limit: 1000)) }
    let wire = try #require(await connected.take())
    let strict = try await open(wire)
    let sender = try await again.value
    wire.refuse()
    let refused = await outcome { try await sender.ended() }.failure
    #expect(refused?.kind == .unavailable)
    #expect(refused?.reason.contains("longer than it takes") == true, "\(String(describing: refused))")
    _ = strict
}

@Test func `nobody at the other end of a WebSocket is unavailable`() async throws {
    let request = URLRequest(url: try #require(URL(string: "ws://127.0.0.1:1/")))
    #expect(await outcome { try await open(WebSocketWire(request, limit: 1000)) }.failure?.kind == .unavailable)
}

#if os(macOS)
@Test func `a program is talked to for as long as somebody holds the link`() async throws {
    let mark = "foundation-\(UUID().uuidString)"
    let ready = Once<JSON>()
    var link: Link? = try await open(
        Program(helper, ["talk", mark]).talk(limit: 1_000_000), versions: [1], news: { ready.settle($0) })
    #expect(await ready.wait() == "ready")
    #expect(try await link?.ask("é", within: .seconds(60)) == ["heard": "é"])
    #expect(try await isLeft(mark))
    link = nil
    let deadline = ContinuousClock.now + .seconds(60)
    while try await isLeft(mark), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    #expect(try await !isLeft(mark))
}

@Test func `a program that dies over a question says why`() async throws {
    let link = try await open(Program(helper, ["talk"]).talk(limit: 1_000_000))
    let failure = await outcome { try await link.ask("die", within: .seconds(60)) }.failure
    #expect(failure?.kind == .unavailable)
    #expect(failure?.reason == "no memory left")
}

@Test func `the last words of a program are the reason, whichever end notices first`() async throws {
    for _ in 0..<30 {
        let failure = await outcome {
            let program = Program("sh", ["-c", "echo no config >&2; exit 3"])
            return try await open(program.talk(limit: 100))
        }.failure
        #expect(failure?.reason == "no config")
        #expect(failure?.kind == .unavailable)
    }
}

@Test func `a program can tidy up after the last word`() async throws {
    try await withFolder { folder in
        let file = folder.appending(path: "tidy")
        let script = #"""
            trap 'exit 1' TERM
            echo '{"hello":{"versions":[1],"quiet":60000}}'
            while read -r line; do case "$line" in *bye*) sleep 0.1; printf done > "$1"; exit;; esac; done
            """#
        let link = try await open(Program("sh", ["-c", script, "sh", file.path]).talk(limit: 1000))
        let started = ContinuousClock.now
        await link.close()
        #expect(try String(contentsOf: file, encoding: .utf8) == "done")
        #expect(started.duration(to: .now) < .seconds(60))
    }
}

@Test func `a program that never says hello is not waited for`() async throws {
    let mark = "foundation-\(UUID().uuidString)"
    let wire = try Program("sh", ["-c", "while :; do sleep 0.1; done", mark]).talk(limit: 100)
    let failure = await outcome {
        try await Link(
            "helper", over: wire, versions: [1], within: .milliseconds(300), quiet: .seconds(60), catchUp: nil,
            answer: nil, news: nil)
    }.failure
    #expect(failure?.kind == .timeout)
    let deadline = ContinuousClock.now + .seconds(60)
    while try await isLeft(mark), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    #expect(try await !isLeft(mark))
}
#endif
