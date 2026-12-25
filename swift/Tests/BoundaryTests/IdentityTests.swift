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

@Test func `a caller that has left is known or refused, and never a failure of the listener`() async throws {
    try await withFolder { folder in
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        // A short name, because a longer one does not fit.
        let path = "/tmp/\(UUID().uuidString.prefix(8))"
        defer { unlink(path) }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        func reach(_ step: (UnsafePointer<sockaddr>) -> Int32) -> Bool {
            withUnsafePointer(to: address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { step($0) == 0 }
            }
        }
        let (listener, one, other) = (
            socket(AF_UNIX, SOCK_STREAM, 0), socket(AF_UNIX, SOCK_STREAM, 0), socket(AF_UNIX, SOCK_STREAM, 0)
        )
        try #require(reach { bind(listener, $0, size) } && listen(listener, 2) == 0)
        try #require(reach { connect(one, $0, size) })
        close(one)
        try #require(reach { connect(other, $0, size) })
        let (gone, there) = (accept(listener, nil, nil), accept(listener, nil, nil))
        defer { [listener, other, gone, there].forEach { close($0) } }
        // The system may still know who it was.
        let left = await outcome { try Caller(of: gone) }
        #expect(left.value?.user == geteuid() || left.failure?.kind == .refused)
        #expect(try Caller(of: there).user == geteuid())
    }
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
