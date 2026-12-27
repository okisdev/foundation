import Foundation

/// The codes that an app has for what it wants to tell a person, each with the values that belong into the sentence.
///
/// ```swift
/// enum Problem: FailureCode {
///     case folderExists(name: String)
///     case signedOut
///
///     enum CodingKeys: String, CodingKey {
///         case folderExists = "folder_exists"
///         case signedOut = "signed_out"
///     }
/// }
/// ```
///
/// The coding keys are the codes that other programs read, so they never change their meaning. A value has a label and is a text or a number.
public protocol FailureCode: Codable, Sendable {}

/// A code and its values, as they cross from one program to another. ``read(as:)`` makes one of the app out of it again.
public struct Code: Equatable, Sendable {
    public let name: String
    /// Texts and numbers.
    public let values: [String: JSON]

    /// A type that is not an enum of cases with texts and numbers ends the program, because nobody could read its codes.
    public init(_ code: some FailureCode) {
        let encoder = JSONEncoder()
        // Whoever reads it finds no number then, and tells the kind.
        encoder.nonConformingFloatEncodingStrategy = .convertToString(
            positiveInfinity: "inf", negativeInfinity: "-inf", nan: "nan")
        guard let json = try? JSON(reading: encoder.encode(code)), let (name, values) = Self.parts(of: json),
            values.allSatisfy({ !$0.key.hasPrefix("_") && Self.isValue($0.value) })
        else { preconditionFailure("\(code) is no code with labeled texts and numbers") }
        self.init(name, values)
    }

    /// Leaves out the values that are neither a text nor a number.
    init(_ name: String, _ values: [String: JSON]) {
        self.name = name
        self.values = values.filter { Self.isValue($0.value) }
    }

    /// The same as a code of the app, or nothing when the app does not know it or a value is missing or is something else.
    public func read<App: FailureCode>(as _: App.Type = App.self) -> App? {
        // Swift writes a case like this.
        if let code = try? JSON.object([name: .object(values)]).decode(App.self) { return code }
        // An enum of texts is written as one.
        return values.isEmpty ? try? JSON.string(name).decode(App.self) : nil
    }

    private static func parts(of json: JSON) -> (String, [String: JSON])? {
        if case .string(let name) = json { return (name, [:]) }
        guard case .object(let cases) = json, cases.count == 1, let (name, values) = cases.first,
            case .object(let values) = values
        else { return nil }
        return (name, values)
    }

    private static func isValue(_ json: JSON) -> Bool {
        switch json {
        case .string, .integer, .number: true
        case .null, .bool, .array, .object: false
        }
    }
}

/// Where a code stands in the JSON of what has one.
enum CodeKeys: String, CodingKey {
    case code
    case values = "with"
}

extension Code {
    /// Reads the code beside other fields, or nothing when there is none.
    static func beside(_ decoder: any Decoder) throws -> Code? {
        let fields = try decoder.container(keyedBy: CodeKeys.self)
        guard let name = try? fields.decode(String.self, forKey: .code) else { return nil }
        return Code(name, (try? fields.decode([String: JSON].self, forKey: .values)) ?? [:])
    }

    func encode(beside encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: CodeKeys.self)
        try fields.encode(name, forKey: .code)
        if !values.isEmpty { try fields.encode(values, forKey: .values) }
    }
}

/// What to tell a person about a failure: the first thing that this app knows of it. Switch over it without a `default`.
public enum Meaning<App: FailureCode> {
    /// A code of the app, with its values.
    case code(App)
    /// The person may not see it, or do it, or has to sign in.
    case denied
    /// It was asked for too often.
    case busy
    case timeout
    case unavailable
    case refused
    case tooLarge
    case broken
    case cancelled
}

extension Meaning: Equatable where App: Equatable {}
extension Meaning: Sendable {}

extension Failure {
    /// What to tell a person. The reason is for whoever repairs the program.
    ///
    /// ```swift
    /// switch failure.meaning(as: Problem.self) {
    /// case .code(.folderExists(let name)): Text("There is a folder called \(name) already.")
    /// case .denied: Text("Sign in to see this.")
    /// …
    /// }
    /// ```
    public func meaning<App: FailureCode>(as _: App.Type = App.self) -> Meaning<App> {
        if let code = code?.read(as: App.self) { return .code(code) }
        switch about {
        case .denied: return .denied
        case .busy: return .busy
        case nil: break
        }
        switch kind {
        case .timeout: return .timeout
        case .unavailable: return .unavailable
        case .refused: return .refused
        case .tooLarge: return .tooLarge
        case .broken: return .broken
        case .cancelled: return .cancelled
        }
    }
}
