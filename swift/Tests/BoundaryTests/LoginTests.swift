import Foundation
import Synchronization
import Testing

@testable import Boundary

struct Token: Checked, Stored {
    static let known: Set = ["name", "lasts"]
    static let version = 1
    var name: String
    /// In a case, how long the access token lasts. In a stored login, until when.
    var lasts: Int

    func from(_ now: Duration) -> Token { Token(name: name, lasts: lasts + Int(now.milliseconds)) }
}

struct KeepCase: Checked {
    static let known: Set = ["stored", "early", "within", "provider", "endFails", "saveFails", "do", "expect"]
    static let parts: [String: any Checked.Type] = [
        "stored": Token.self, "provider": Step.self, "do": Action.self, "expect": Expect.self,
    ]
    let stored: Token?
    let early: Int
    let within: Int
    let provider: [Step]
    let endFails: Bool?
    let saveFails: Int?
    let `do`: [Action]
    let expect: Expect

    struct Step: Checked {
        static let known: Set = ["after", "grants", "over", "refuses", "away", "page", "hang"]
        static let parts: [String: any Checked.Type] = ["grants": Token.self]
        let after: Int?
        let grants: Token?
        let over: Bool?
        let refuses: Bool?
        let away: Bool?
        let page: Bool?
        let hang: Bool?
    }

    struct Action: Checked {
        static let known: Set = ["at", "leaves", "ask", "insteadOf", "signIn", "signOut", "look", "elsewhere"]
        static let parts: [String: any Checked.Type] = ["signIn": Token.self, "elsewhere": Token.self]
        let at: Int
        let leaves: Int?
        let ask: Bool?
        let insteadOf: String?
        let signIn: Token?
        let signOut: Bool?
        let look: Bool?
        let elsewhere: Token?
    }

    struct Expect: Checked {
        static let known: Set = ["answers", "stored", "spent", "ended"]
        static let parts: [String: any Checked.Type] = ["answers": Answer.self]
        let answers: [Answer]
        let stored: String?
        let spent: [String]
        let ended: [String]
    }

    struct Answer: Checked {
        static let known: Set = ["login", "failure", "left", "took"]
        static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self]
        /// Left out and `null` are the same here, because only what asks has a login to answer.
        let login: String?
        let failure: ExpectedFailure?
        let left: Bool?
        let took: [Int]?
    }
}

private final class Provider: LoginProvider {
    let steps: [KeepCase.Step]
    let endFails: Bool
    let spent = Mutex<[String]>([])
    let ended = Mutex<[String]>([])

    init(_ steps: [KeepCase.Step], endFails: Bool = false) {
        self.steps = steps
        self.endFails = endFails
    }

    func left(_ login: Token) -> Duration { max(.zero, .milliseconds(login.lasts) - Time.now) }

    func refresh(_ login: Token) async throws -> Refreshed<Token> {
        let step = spent.withLock { spent in
            spent.append(login.name)
            return steps[min(spent.count, steps.count) - 1]
        }
        try await Time.sleep(.milliseconds(step.after ?? 0))
        if step.hang == true { try await Time.sleep(.seconds(86_400)) }
        if step.away == true { throw URLError(.notConnectedToInternet) }
        if step.refuses == true { throw Failure(.refused, "invalid_target") }
        if step.page == true { throw Failure(.refused, "403") }
        if step.over == true { return .over }
        return .login(try #require(step.grants).from(Time.now))
    }

    func end(_ login: Token) async throws {
        if endFails { throw URLError(.notConnectedToInternet) }
        ended.withLock { $0.append(login.name) }
    }
}

private final class MemorySlot: Slot {
    let name = "memory"
    private let data: Mutex<Data?>
    private let fails: Mutex<Int>

    init(_ login: Token?, fails: Int = 0) throws {
        data = Mutex(try login.map(Self.data))
        self.fails = Mutex(fails)
    }

    static func data(_ login: Token) throws -> Data {
        Data(#"{"version":1,"data":{"name":"\#(login.name)","lasts":\#(login.lasts)}}"#.utf8)
    }

    func read() -> Data? { data.withLock { $0 } }

    func write(_ data: Data) throws {
        let isFailing = fails.withLock { fails in
            fails -= 1
            return fails >= 0
        }
        if isFailing { throw Failure(.unavailable, "the disk is full") }
        self.data.withLock { $0 = data }
    }

    func store(_ login: Token) throws {
        let data = try Self.data(login)
        self.data.withLock { $0 = data }
    }

    func setAside() throws -> String { throw Failure(.broken, "a case never stores anything else than a login") }

    var login: String? { get throws { try Store(self, initial: Token?.none).value?.name } }
}

@Test(arguments: try cases("login", "keep", KeepCase.self))
func keep(_ one: Case<KeepCase>) async throws {
    let given = one.fields
    try await Simulation.run { clock in
        let slot = try MemorySlot(given.stored, fails: given.saveFails ?? 0)
        let provider = Provider(given.provider, endFails: given.endFails ?? false)
        let login = try await Login(
            "provider", provider, in: slot, within: .milliseconds(given.within), early: .milliseconds(given.early))

        // Every login that somebody can have used so far.
        let known = Shared(given.stored.map { [$0] } ?? [])

        @concurrent @Sendable func run(_ action: KeepCase.Action) async throws -> String? {
            if action.look == true { return try slot.login }
            if action.ask == true || action.insteadOf != nil {
                let used = known.withLock { $0.first { $0.name == action.insteadOf } }
                let answer =
                    if action.ask == true {
                        try await login.current()
                    } else {
                        try await login.current(insteadOf: #require(used))
                    }
                if let answer { known.withLock { $0.append(answer) } }
                return answer?.name
            }
            if let other = action.elsewhere {
                try slot.store(other.from(clock.now))
            } else if let new = action.signIn {
                try await login.signIn(new.from(clock.now))
            } else {
                try #require(action.signOut == true)
                try await login.signOut()
            }
            return nil
        }
        let doing = given.do.map { action in
            Task(executorPreference: clock) { () -> (login: String?, failure: Failure?, took: Duration) in
                try await clock.sleep(until: .milliseconds(action.at))
                let started = clock.now
                let task = Task(executorPreference: clock) { await outcome { try await run(action) } }
                if let time = action.leaves {
                    try await clock.sleep(.milliseconds(time))
                    task.cancel()
                }
                let (value, failure) = await task.value
                return (value ?? nil, failure, clock.now - started)
            }
        }
        #expect(doing.count == given.expect.answers.count)
        for (task, expected) in zip(doing, given.expect.answers) {
            let (name, failure, took) = try await task.value
            if expected.left == true {
                #expect(failure?.kind == .cancelled)
            } else {
                expect(failure, expected.failure)
            }
            #expect(name == expected.login)
            expect(took, expected.took)
        }
        // What nobody waits for any more ends too.
        await login.close()
        #expect(try slot.login == given.expect.stored)
        #expect(provider.spent.withLock { $0 } == given.expect.spent)
        #expect(provider.ended.withLock { $0 } == given.expect.ended)
    }
}

/// A place that answers when the test lets it.
private final class SlowSlot: Slot {
    let name = "slow"
    let slot: MemorySlot
    let gate = DispatchSemaphore(value: 0)

    init(_ slot: MemorySlot) { self.slot = slot }

    func read() throws -> Data? { slot.read() }
    func write(_ data: Data) throws {
        gate.wait()
        try slot.write(data)
    }
    func setAside() throws -> String { try slot.setAside() }
}

private let lasting = Token(name: "a", lasts: .max / 2)

@Test func `a slow place does not keep a sign-out from ending the login`() async throws {
    let slot = SlowSlot(try MemorySlot(lasting))
    let provider = Provider([])
    let login = try await Login("provider", provider, in: slot, within: .milliseconds(100), early: .zero)
    let failure = await outcome { try await login.signOut() }.failure
    #expect(failure == Failure(.timeout, "the place that keeps the login does not answer").by("provider"))
    // Also when the task that closes it is cancelled.
    let closing = Task { await login.close() }
    closing.cancel()
    slot.gate.signal()
    await closing.value
    #expect(try slot.slot.login == nil)
    #expect(provider.ended.withLock { $0 } == ["a"])
}

@Test func `closing waits for a sign-in that has begun`() async throws {
    let slot = SlowSlot(try MemorySlot(nil))
    let login = try await Login("provider", Provider([]), in: slot, within: .milliseconds(100), early: .zero)
    #expect(await outcome { try await login.signIn(lasting) }.failure?.kind == .timeout)
    let isClosed = Mutex(false)
    let closing = Task {
        await login.close()
        isClosed.withLock { $0 = true }
    }
    try await Task.sleep(for: .milliseconds(100))
    #expect(!isClosed.withLock { $0 })
    slot.gate.signal()
    await closing.value
    #expect(try slot.slot.login == "a")
}

@Test func `a refresh that ends while the place is busy is not lost`() async throws {
    let slot = SlowSlot(try MemorySlot(Token(name: "a", lasts: 0), fails: 1))
    let step = KeepCase.Step(
        after: 20, grants: Token(name: "b", lasts: .max / 4), over: nil, refuses: nil, away: nil, page: nil, hang: nil)
    let provider = Provider([step])
    let login = try await Login("provider", provider, in: slot, within: .milliseconds(100), early: .zero)
    async let asked = outcome { try await login.current() }
    async let signedIn = outcome { try await login.signIn(lasting) }
    #expect(await asked.failure?.kind == .timeout)
    #expect(await signedIn.failure?.kind == .timeout)
    // Nobody signed in after all, so the login that was refreshed is still the one.
    for _ in 0..<3 { slot.gate.signal() }
    await login.close()
    let deadline = ContinuousClock.now + .seconds(60)
    while await outcome({ try await login.current() }).value??.name != "b" {
        try #require(ContinuousClock.now < deadline)
    }
    #expect(provider.spent.withLock { $0 } == ["a"])
}

@Test func `a login that cannot be read is set aside, and one of a newer app is left alone`() async throws {
    try await withFolder { folder in
        let url = folder.appending(path: "login.json")
        try replace(url, with: Data("not json".utf8))
        let login = try await Login("provider", Provider([]), in: FileSlot(url), within: .seconds(60), early: .zero)
        #expect(try await login.current() == nil)
        #expect(try String(contentsOfFile: try #require(login.setAside), encoding: .utf8) == "not json")
        try await login.signIn(lasting)
        try await login.signOut()
        #expect(login.setAside != nil)
        try replace(url, with: Data(#"{"version":2,"data":{}}"#.utf8))
        let newer = await outcome {
            try await Login("provider", Provider([]), in: FileSlot(url), within: .seconds(60), early: .zero)
        }
        #expect(newer.failure?.kind == .refused)
        #expect(newer.failure?.peer == url.path)
    }
}
