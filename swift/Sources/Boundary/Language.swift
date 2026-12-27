import Foundation

/// The language to speak with a person, one of those that the app speaks: `first`, which is also for everyone who reads none of them, or one of the `others`.
///
/// The system picks the language of a string catalog in the same spirit, so this is for texts that come from elsewhere, such as a service.
///
/// ```swift
/// let language = pickLanguage("en", "de", "zh-Hans", chosen: settings.value.language)
/// ```
///
/// - Parameters:
///   - chosen: What the person chose in the app. Store that, and nothing when they follow their system.
///   - preferred: The languages of their system in order.
public func pickLanguage(
    _ first: String, _ others: String..., chosen: String? = nil, preferred: [String] = Locale.preferredLanguages
) -> String {
    pickLanguage(of: [first] + others, chosen: chosen, preferred: preferred) ?? first
}

func pickLanguage(of speaks: [String], chosen: String?, preferred: [String]) -> String? {
    let known = speaks.compactMap { name in Tag(name).map { (name: name, tag: $0) } }
    let wanted = ([chosen].compactMap(\.self) + preferred).compactMap(Tag.init)
    func find(_ fits: (Tag, Tag) -> Bool) -> String? {
        for one in wanted {
            let same = known.filter { $0.tag.language == one.language && fits($0.tag, one) }
            if let nearest = same.first(where: { $0.tag.region == one.region }) ?? same.first { return nearest.name }
        }
        return nil
    }
    return find { $0.hasScript(of: $1) } ?? find { _, _ in true }
}

/// What a tag such as `zh-Hant-HK` says.
private struct Tag {
    let language: String
    let script: String?
    let region: String?

    init?(_ text: String) {
        var parts = text.trimmingCharacters(in: .whitespacesAndNewlines).split(
            omittingEmptySubsequences: false, whereSeparator: { $0 == "-" || $0 == "_" })[...]
        func isLetters(_ part: Substring, _ count: Int) -> Bool {
            part.utf8.count == count && part.allSatisfy { $0.isASCII && $0.isLetter }
        }
        func isDigits(_ part: Substring) -> Bool {
            part.utf8.count == 3 && part.allSatisfy { $0.isASCII && $0.isNumber }
        }
        guard let first = parts.popFirst(), isLetters(first, 2) || isLetters(first, 3) else { return nil }
        language = first.lowercased()
        var written: String?
        if let next = parts.first, isLetters(next, 4) { written = parts.removeFirst().lowercased() }
        let place = parts.first.flatMap { isLetters($0, 2) || isDigits($0) ? $0.uppercased() : nil }
        if place != nil { parts.removeFirst() }
        guard
            parts.allSatisfy({
                (1...8).contains($0.utf8.count) && $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }
            })
        else { return nil }
        region = place
        let usual = ["TW", "HK", "MO"].contains(place) ? "hant" : "hans"
        script = written ?? (language == "zh" ? usual : nil)
    }

    /// One that names no script can have any.
    func hasScript(of other: Tag) -> Bool {
        script == nil || other.script == nil || script == other.script
    }
}
