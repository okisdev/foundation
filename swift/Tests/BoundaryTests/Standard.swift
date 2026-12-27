import Foundation
import Synchronization
import Testing

@testable import Boundary

private let folder = URL(filePath: #filePath).appending(path: "../../../../standard").standardized

private let servesNobody = "an app for a Mac, a phone, or a watch asks services and is none"

/// The groups and cases that Swift cannot run, with the reason.
let unsupported: [String: String] = [
    "identity.token":
        "the package has no way to check a token, so a service brings one and `accept` tells its answers apart",
    "language.accepted": servesNobody,
    "service.body": servesNobody,
    "service.tries": servesNobody,
    "service.signature": servesNobody,
    "service.once": servesNobody,
    "service.status": servesNobody,
    "log.ends/ends-told-inside": servesNobody,
    "log.ends/ends-told-peer": servesNobody,
    "log.ends/ends-told-named": servesNobody,
    "log.ends/ends-told-whole": servesNobody,
    "log.ends/ends-told-cancelled": servesNobody,
    "work.worker/crash-restarted": "a trap ends the whole program, so nothing in it can notice",
    "work.worker/waiting-visible": "a trap ends the whole program, so nothing in it can notice",
    "work.worker/forced-to-stop": "Swift cannot end a task that ignores its cancellation",
    "work.worker/owner-gone-ignored": "Swift cannot end a task that ignores its cancellation",
    "work.worker/rests-by-force": "Swift cannot end a task that ignores its cancellation",
]

/// One case of the standard. `Fields` names everything the runner checks, so that a field it does not check yet fails.
struct Case<Fields: Checked>: Sendable, CustomTestStringConvertible {
    let id: String
    let says: String
    let fields: Fields

    var testDescription: String { "\(id): \(says)" }
}

/// A part of a case that names its fields.
protocol Checked: Decodable, Sendable {
    static var known: Set<String> { get }
    /// The parts further in, by the field that holds one of them or a list.
    static var parts: [String: any Checked.Type] { get }
}

extension Checked {
    static var parts: [String: any Checked.Type] { [:] }
}

struct UnknownField: Error {
    let name: String
}

private func check(_ json: Any, _ type: any Checked.Type) throws {
    if let list = json as? [Any] { return try list.forEach { try check($0, type) } }
    guard let fields = json as? [String: Any] else { return }
    for (name, value) in fields {
        guard type.known.contains(name) else { throw UnknownField(name: name) }
        if let part = type.parts[name] { try check(value, part) }
    }
}

func groups(_ boundary: String) throws -> [String: [[String: Any]]] {
    let json = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "\(boundary).json")))
    return try #require(json as? [String: [[String: Any]]])
}

/// The cases of one group that Swift can run.
func cases<Fields: Checked>(_ boundary: String, _ group: String, _: Fields.Type = Fields.self) throws -> [Case<Fields>]
{
    let all = try #require(try groups(boundary)[group])
    let found = try all.compactMap { one -> Case<Fields>? in
        var given = one
        let id = try #require(given.removeValue(forKey: "id") as? String)
        let says = try #require(given.removeValue(forKey: "says") as? String)
        given["rule"] = nil
        if unsupported["\(boundary).\(group)/\(id)"] != nil { return nil }
        do {
            try check(given, Fields.self)
            let fields = try JSONDecoder().decode(Fields.self, from: JSONSerialization.data(withJSONObject: given))
            return Case(id: id, says: says, fields: fields)
        } catch {
            Issue.record("\(id) cannot be read: \(error)")
            return nil
        }
    }
    try #require(!found.isEmpty)
    return found
}

struct ExpectedFailure: Checked {
    static let known: Set = ["kind", "reason", "peer", "about", "code", "with"]
    let kind: Failure.Kind
    let reason: String?
    let peer: String?
    var about: Failure.About?
    var code: String?
    var with: [String: JSON]?

    /// The failure itself, where a case says what happens and not what is expected.
    var made: Failure {
        Failure(kind, reason ?? "", about: about).coded(code.map { Code($0, with ?? [:]) }).by(peer ?? "")
    }
}

func expect(_ failure: Failure?, _ expected: ExpectedFailure?, at location: SourceLocation = #_sourceLocation) {
    #expect(failure?.kind == expected?.kind, "\(String(describing: failure))", sourceLocation: location)
    if let reason = expected?.reason, !reason.isEmpty {
        #expect(failure?.reason.contains(reason) == true, "\(String(describing: failure))", sourceLocation: location)
    }
    if let expected {
        let code = expected.code.map { Code($0, expected.with ?? [:]) }
        #expect(failure?.about == expected.about, sourceLocation: location)
        #expect(failure?.code == code, sourceLocation: location)
    }
    if let peer = expected?.peer { #expect(failure?.peer == peer, sourceLocation: location) }
}

func expect(_ took: Duration, _ expected: [Int]?, at location: SourceLocation = #_sourceLocation) {
    guard let expected else { return }
    #expect(took >= .milliseconds(expected[0]) && took <= .milliseconds(expected[1]), sourceLocation: location)
}

/// A value that several tasks of a test change. The compiler of Swift 6.3 does not follow a `Mutex` of a function into them.
final class Shared<Value: Sendable>: Sendable {
    private let state: Mutex<Value>

    init(_ value: Value) { state = Mutex(value) }

    func withLock<Result: Sendable>(_ step: (inout Value) throws -> Result) rethrows -> Result {
        try state.withLock { value throws -> Result in try step(&value) }
    }
}

/// What something came to, as one of the two.
func outcome<Value>(_ step: () async throws -> Value) async -> (value: Value?, failure: Failure?) {
    do { return (try await step(), nil) } catch { return (nil, Failure(error)) }
}

@Test func `every group of the standard is run, or says why it cannot be`() throws {
    let tests = try FileManager.default.contentsOfDirectory(
        at: URL(filePath: #filePath).deletingLastPathComponent(), includingPropertiesForKeys: nil)
    let source = try tests.filter { $0.pathExtension == "swift" }.map { try String(contentsOf: $0, encoding: .utf8) }
        .joined()
    let boundaries = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        .filter { $0.hasSuffix(".json") }.map { $0.replacing(".json", with: "") }
        // The shared workflows implement it for every language, and `scripts/ci.mjs` runs its cases.
        .filter { $0 != "ci" }
    for boundary in boundaries {
        for (group, cases) in try groups(boundary) {
            let name = "\(boundary).\(group)"
            #expect(source.contains("cases(\"\(boundary)\", \"\(group)\"") != (unsupported[name] != nil), "\(name)")
            let ids = Set(cases.compactMap { $0["id"] as? String })
            for key in unsupported.keys where key.hasPrefix("\(name)/") {
                #expect(ids.contains(String(key.dropFirst(name.count + 1))), "\(key)")
            }
        }
    }
}
