import Foundation
import Testing

@testable import Boundary

struct MatchCase: Checked {
    static let known: Set = ["remembered", "seen", "expect"]
    let remembered: Identity
    let seen: Identity
    let expect: Identity.Match
}

@Test(arguments: try cases("identity", "match", MatchCase.self))
func match(_ one: Case<MatchCase>) {
    #expect(one.fields.remembered.compare(one.fields.seen) == one.fields.expect)
}

struct CallerCase: Checked {
    static let known: Set = ["owner", "caller", "expect"]
    let owner: uid_t
    let caller: uid_t
    let expect: String
}

@Test(arguments: try cases("identity", "caller", CallerCase.self))
func caller(_ one: Case<CallerCase>) async {
    let caller = Caller(user: one.fields.caller, process: nil)
    let failure = await outcome { try caller.mustBe(one.fields.owner) }.failure
    #expect(failure?.kind == (one.fields.expect == "refused" ? .refused : nil))
}

@Test func `the system names the caller`() throws {
    var ends: [Int32] = [0, 0]
    try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &ends) == 0)
    defer { ends.forEach { close($0) } }
    let caller = try Caller(of: ends[0])
    #expect(caller == Caller(user: geteuid(), process: getpid()))
    try caller.mustBe()
    #expect(throws: Failure.self) { try caller.mustBe(geteuid() + 1) }
    #expect(throws: Failure.self) { try Caller(of: -1) }
}

@Test func `keys that cannot be read do not make a token bad`() async {
    #expect(await outcome { try await accept("accounts") { "person" } }.value == "person")
    #expect(await outcome { try await accept("accounts") { String?.none } }.failure?.kind == .refused)
    let away = await outcome { try await accept("accounts") { () -> String? in throw Failure(.refused, "404") } }
        .failure
    #expect(away == Failure(.unavailable, "404").by("accounts"))
}

#if os(macOS)
struct GrantCase: Checked {
    static let known: Set = ["parent", "grants", "prints", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": Expect.self]
    let parent: [String: String]
    let grants: [String]
    let prints: String
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["sees"]
        let sees: Bool
    }
}

@Test(arguments: try cases("identity", "program", GrantCase.self))
func grants(_ one: Case<GrantCase>) async throws {
    let given = one.fields
    // Changing the variables of a process is not safe while others read them.
    let parent = ProcessInfo.processInfo.environment.merging(given.parent) { $1 }
    let program = Program(
        "printenv", [given.prints], grants: given.grants, variables: [:], directory: nil, parent: parent)
    let (text, failure) = await outcome { try await program.run(within: .seconds(60), limit: 1024).text() }
    #expect(text == (given.expect.sees ? given.parent[given.prints] : nil))
    #expect(failure?.kind == (given.expect.sees ? nil : .refused))
}
#endif
