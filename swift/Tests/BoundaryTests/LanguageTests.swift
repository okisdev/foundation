import Testing

@testable import Boundary

struct PickCase: Checked {
    static let known: Set = ["speaks", "chosen", "preferred", "expect"]
    let speaks: [String]
    let chosen: String?
    let preferred: [String]
    let expect: String
}

@Test(arguments: try cases("language", "pick", PickCase.self))
func `the language for a person`(_ one: Case<PickCase>) {
    let (speaks, given) = (one.fields.speaks, one.fields)
    let picked = pickLanguage(of: speaks, chosen: given.chosen, preferred: given.preferred) ?? speaks[0]
    #expect(picked == given.expect)
}

@Test func `an app names its languages`() {
    #expect(pickLanguage("en", "de", preferred: ["de-CH"]) == "de")
    #expect(pickLanguage("en", "de", preferred: ["nl"]) == "en")
}
