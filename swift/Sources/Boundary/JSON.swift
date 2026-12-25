import Foundation

/// How many lists and objects can lie inside of each other. What goes through them needs the stack for each, and a peer could use all of it up.
private let deepest = 100

/// Any piece of JSON, for what crosses a ``Link``. A type of the app becomes one with ``init(_:)``, and comes back with ``decode(_:)``.
public enum JSON: Equatable, Sendable {
    case null
    case bool(Bool)
    case integer(Int64)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    /// What a value looks like as JSON.
    public init(_ value: some Encodable) throws(Failure) {
        do {
            self = try JSON(reading: JSONEncoder().encode(value))
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure(.refused, "it cannot be sent: \(error)")
        }
    }

    /// Reads it as this type.
    public func decode<Value: Decodable>(_ type: Value.Type = Value.self) throws(Failure) -> Value {
        do {
            return try JSONDecoder().decode(type, from: bytes())
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure(.broken, "it makes no sense: \(error)")
        }
    }

    /// Reads a text, and refuses one that is nested too deeply before anything goes into it.
    init(reading bytes: Data) throws(Failure) {
        guard Self.isShallow(bytes) else { throw Self.tooDeep }
        guard let found = try? JSONSerialization.jsonObject(with: bytes, options: .fragmentsAllowed) else {
            throw Failure(.broken, "it is not JSON")
        }
        self = Self.value(of: found)
    }

    private static let tooDeep = Failure(.refused, "it is nested deeper than \(deepest) levels")

    /// Counts the brackets outside of strings.
    private static func isShallow(_ bytes: Data) -> Bool {
        bytes.withUnsafeBytes { bytes in
            var (depth, isInString, isEscaped) = (0, false, false)
            for byte in bytes {
                if isInString {
                    if isEscaped {
                        isEscaped = false
                    } else if byte == UInt8(ascii: "\\") {
                        isEscaped = true
                    } else if byte == UInt8(ascii: "\"") {
                        isInString = false
                    }
                    continue
                }
                switch byte {
                case UInt8(ascii: "\""): isInString = true
                case UInt8(ascii: "["), UInt8(ascii: "{"):
                    depth += 1
                    if depth > deepest { return false }
                case UInt8(ascii: "]"), UInt8(ascii: "}"): depth -= 1
                default: break
                }
            }
            return true
        }
    }

    /// It asks for the class once and goes over the collections as they are, because turning each into one of Swift first takes many times as long.
    private static func value(of found: Any) -> JSON {
        let found = found as AnyObject
        switch CFGetTypeID(found) {
        case CFStringGetTypeID(): return .string(found as? String ?? "")
        case CFDictionaryGetTypeID():
            guard let object = found as? NSDictionary, object.count > 0 else { return .object([:]) }
            var fields = [String: JSON](minimumCapacity: object.count)
            for (name, item) in object { if let name = name as? String { fields[name] = value(of: item) } }
            return .object(fields)
        case CFArrayGetTypeID():
            guard let array = found as? NSArray, array.count > 0 else { return .array([]) }
            return .array(array.map(value))
        case CFBooleanGetTypeID(): return .bool(found as? Bool ?? false)
        case CFNumberGetTypeID():
            guard let number = found as? NSNumber else { return .null }
            if !CFNumberIsFloatType(number), let integer = Int64(exactly: number) { return .integer(integer) }
            let double = number.doubleValue
            // As other languages see it, 1.0 is 1. Past this, not every whole number has a place of its own.
            let isWhole = double.rounded() == double && abs(double) < 9_007_199_254_740_992
            return isWhole ? .integer(Int64(double)) : .number(double)
        default: return .null
        }
    }

    /// Writes it down as one line, unless it is nested too deeply or holds a number that JSON has not.
    func bytes() throws(Failure) -> Data {
        // Without going into it, because this is what finds out whether that is safe.
        var rest = [(self, 1)]
        while let (value, depth) = rest.popLast() {
            switch value {
            case .number(let number) where !number.isFinite:
                throw Failure(.refused, "\(number) is no number in JSON")
            case .array(let array):
                guard depth <= deepest else { throw Self.tooDeep }
                rest += array.map { ($0, depth + 1) }
            case .object(let object):
                guard depth <= deepest else { throw Self.tooDeep }
                rest += object.values.map { ($0, depth + 1) }
            case .null, .bool, .integer, .number, .string: break
            }
        }
        do {
            return try JSONSerialization.data(
                withJSONObject: plain, options: [.fragmentsAllowed, .withoutEscapingSlashes])
        } catch {
            throw Failure(.refused, "it cannot be sent: \(error)")
        }
    }

    private var plain: Any {
        switch self {
        case .null: NSNull()
        case .bool(let bool): bool
        case .integer(let integer): NSNumber(value: integer)
        case .number(let number): number
        case .string(let string): string
        case .array(let array): array.map(\.plain)
        case .object(let object): object.mapValues(\.plain)
        }
    }

    public subscript(name: String) -> JSON? {
        if case .object(let fields) = self { fields[name] } else { nil }
    }
}

extension JSON: Codable {
    public init(from decoder: any Decoder) throws {
        guard decoder.codingPath.count <= deepest else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: [], debugDescription: "it is nested deeper than \(deepest) levels"))
        }
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let bool = try? value.decode(Bool.self) {
            self = .bool(bool)
        } else if let integer = try? value.decode(Int64.self) {
            self = .integer(integer)
        } else if let number = try? value.decode(Double.self) {
            self = .number(number)
        } else if let string = try? value.decode(String.self) {
            self = .string(string)
        } else if let array = try? value.decode([JSON].self) {
            self = .array(array)
        } else {
            self = .object(try value.decode([String: JSON].self))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        guard encoder.codingPath.count <= deepest else {
            throw EncodingError.invalidValue(
                self, .init(codingPath: [], debugDescription: "it is nested deeper than \(deepest) levels"))
        }
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let bool): try value.encode(bool)
        case .integer(let integer): try value.encode(integer)
        case .number(let number): try value.encode(number)
        case .string(let string): try value.encode(string)
        case .array(let array): try value.encode(array)
        case .object(let object): try value.encode(object)
        }
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral,
    ExpressibleByBooleanLiteral, ExpressibleByNilLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral
{
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .integer(value) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(nilLiteral: ()) { self = .null }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSON)...) { self = .object(Dictionary(elements) { $1 }) }
}
