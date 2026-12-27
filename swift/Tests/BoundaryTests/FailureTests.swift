import Foundation
import Testing

@testable import Boundary

/// The codes of the app in the cases.
private enum Problem: FailureCode, Equatable {
    case folderExists(name: String)
    case tooMany(count: Int)
    case signedOut

    enum CodingKeys: String, CodingKey {
        case folderExists = "folder_exists"
        case tooMany = "too_many"
        case signedOut = "signed_out"
    }
}

struct JSONCase: Checked {
    static let known: Set = ["json", "expect"]
    let json: JSON
    let expect: JSON?
}

@Test(arguments: try cases("failure", "json", JSONCase.self))
func `failure as json`(_ one: Case<JSONCase>) throws {
    let failure = try? one.fields.json.decode(Failure.self)
    #expect(try failure.map { try JSON($0) } == one.fields.expect)
}

struct MeaningCase: Checked {
    static let known: Set = ["failure", "expect"]
    static let parts: [String: any Checked.Type] = ["failure": ExpectedFailure.self, "expect": Expect.self]
    let failure: ExpectedFailure
    let expect: Expect

    struct Expect: Checked {
        static let known: Set = ["code", "with", "about", "kind"]
        let code: String?
        let with: [String: JSON]?
        let about: String?
        let kind: String?
    }
}

@Test(arguments: try cases("failure", "meaning", MeaningCase.self))
func meaning(_ one: Case<MeaningCase>) {
    let (kind, about, code): (String?, String?, Code?) =
        switch one.fields.failure.made.meaning(as: Problem.self) {
        case .code(let problem): (nil, nil, Code(problem))
        case .denied: (nil, "denied", nil)
        case .busy: (nil, "busy", nil)
        case .timeout: ("timeout", nil, nil)
        case .unavailable: ("unavailable", nil, nil)
        case .refused: ("refused", nil, nil)
        case .tooLarge: ("too_large", nil, nil)
        case .broken: ("broken", nil, nil)
        case .cancelled: ("cancelled", nil, nil)
        }
    let expected = one.fields.expect
    #expect(kind == expected.kind)
    #expect(about == expected.about)
    #expect(code == expected.code.map { Code($0, expected.with ?? [:]) })
}

struct AnswerCase: Checked {
    static let known: Set = ["status", "body", "expect"]
    static let parts: [String: any Checked.Type] = ["expect": ExpectedFailure.self]
    let status: Int
    let body: JSON
    let expect: ExpectedFailure
}

@Test(arguments: try cases("failure", "answer", AnswerCase.self))
func answer(_ one: Case<AnswerCase>) async throws {
    let body = String(decoding: try one.fields.body.bytes(), as: UTF8.self)
    let server = try await Server { _, _ in ([head("\(one.fields.status) No"), body], .zero, true) }
    let failure = await outcome { try await request(server.url("/"), within: .seconds(60), limit: 5) }.failure
    expect(failure, one.fields.expect)
}

@Test func `a code of the app comes back as it was`() {
    enum Plain: String, FailureCode { case signedOut = "signed_out" }
    let failure = Failure(.refused, "music is there already", code: Problem.folderExists(name: "music"))
    #expect(failure.code == Code("folder_exists", ["name": "music"]))
    #expect(failure.code?.read(as: Problem.self) == .folderExists(name: "music"))
    #expect(Code(Plain.signedOut) == Code(Problem.signedOut))
    #expect(Code(Plain.signedOut).read(as: Plain.self) == .signedOut)
    #expect(failure.code?.read(as: Plain.self) == nil)
}

@Test func `a number that is none does not hide the failure`() {
    enum Odd: FailureCode, Equatable { case slow(rate: Double) }
    #expect(Failure(.refused, "a", code: Odd.slow(rate: .nan)).meaning(as: Odd.self) == .refused)
}

#if os(macOS)
@Test func `a code that nobody could read ends the program`() async {
    await #expect(processExitsWith: .failure) {
        enum Unlabeled: FailureCode { case folder(String) }
        _ = Code(Unlabeled.folder("music"))
    }
}
#endif
