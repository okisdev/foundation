import Foundation

/// A failure that says who failed and why.
public struct Failure: Error, Equatable, Sendable {
    /// What went wrong, as one of six kinds that every implementation of the standard shares.
    public enum Kind: String, Codable, Sendable {
        /// The deadline came first.
        case timeout
        /// The peer could not be reached, or said to come back later. The only kind that can pass by itself.
        case unavailable
        /// The peer answered, and the answer is no.
        case refused
        /// The answer passed the size the caller allowed.
        case tooLarge = "too_large"
        /// The answer arrived and makes no sense.
        case broken
        /// The caller stopped it.
        case cancelled
    }

    static let longestReason = 2000

    public let kind: Kind
    /// The other side, in words a person knows. A call fills it in.
    public private(set) var peer = ""
    /// The peer's own words, cut at 2,000 characters.
    public let reason: String
    /// How often the call was tried.
    public private(set) var attempts = 0
    /// What a refusal or an outage is about, when it needs another answer than the rest of its kind.
    public private(set) var about: About?
    /// What the app wants to tell a person. ``meaning(as:)`` reads it.
    public private(set) var code: Code?
    /// The name under which a service recorded the whole failure, when it told only a part of it. Show it to the person, who can pass it on.
    public private(set) var id: String?
    /// The least time to wait before trying again, when the peer named one. It stays in this program and is not part of the JSON.
    public private(set) var retryAfter: Duration?

    /// What decides the next step beside the kind.
    public enum About: String, Codable, Sendable {
        /// The peer does not let this person see it, or do it.
        case denied
        /// The peer was asked too often.
        case busy
    }

    /// - Parameters:
    ///   - reason: What happened, for whoever repairs the program.
    ///   - code: What to tell a person about it.
    public init(
        _ kind: Kind, _ reason: String, about: About? = nil, code: (any FailureCode)? = nil,
        retryAfter: Duration? = nil
    ) {
        self.kind = kind
        self.reason = String(reason.prefix(Self.longestReason))
        self.about = about
        self.code = code.map { Code($0) }
        self.retryAfter = retryAfter
    }

    /// Turns anything that was thrown into a failure. What nobody expected is `broken`.
    public init(_ error: any Error) {
        if let failure = error as? Failure {
            self = failure
            return
        }
        self.init(Self.kind(of: error), Self.words(of: error))
    }

    /// Names the peer, unless a call further in already did.
    func by(_ peer: String, attempts: Int = 1) -> Failure {
        guard self.peer.isEmpty else { return self }
        var named = self
        named.peer = peer
        named.attempts = attempts
        return named
    }

    /// The same failure with another code.
    func coded(_ code: Code?) -> Failure {
        var coded = self
        coded.code = code
        return coded
    }

    /// The same failure under the name of its record.
    func named(_ id: String?) -> Failure {
        var named = self
        named.id = id
        return named
    }

    /// The same failure with another reason.
    func because(_ reason: String) -> Failure {
        Failure(kind, reason, about: about, retryAfter: retryAfter).coded(code).named(id)
            .by(peer, attempts: attempts)
    }

    /// What is left of it once it was stored.
    var stored: Failure {
        var stored = self
        stored.retryAfter = nil
        return stored
    }

    private static func kind(of error: any Error) -> Kind {
        switch error {
        case is CancellationError: return .cancelled
        case is DecodingError, is EncodingError: return .broken
        case let error as URLError:
            switch error.code {
            case .timedOut: return .timeout
            case .cancelled, .userCancelledAuthentication: return .cancelled
            case .badURL, .unsupportedURL, .appTransportSecurityRequiresSecureConnection, .fileDoesNotExist,
                .noPermissionsToReadFile, .userAuthenticationRequired:
                return .refused
            case .badServerResponse, .cannotDecodeRawData, .cannotDecodeContentData, .cannotParseResponse,
                .httpTooManyRedirects:
                return .broken
            case .dataLengthExceedsMaximum: return .tooLarge
            default: return .unavailable
            }
        case let error as POSIXError: return kind(of: error.code)
        case let error as CocoaError:
            if let cause = error.underlying as? POSIXError { return kind(of: cause.code) }
            switch error.code {
            case .fileNoSuchFile, .fileReadNoSuchFile, .fileReadNoPermission, .fileWriteNoPermission,
                .fileReadInvalidFileName, .fileWriteInvalidFileName, .fileWriteVolumeReadOnly,
                .fileWriteFileExists:
                return .refused
            case .fileWriteOutOfSpace: return .unavailable
            case .userCancelled: return .cancelled
            default: return .broken
            }
        default: return .broken
        }
    }

    private static func kind(of code: POSIXErrorCode) -> Kind {
        switch code {
        case .ENOENT, .ENOTDIR, .EISDIR, .EACCES, .EPERM, .EROFS, .EINVAL, .ELOOP, .EEXIST, .ENOTSUP, .ENOEXEC:
            .refused
        case .ECANCELED: .cancelled
        default: .unavailable
        }
    }

    private static func words(of error: any Error) -> String {
        if let words = (error as? any LocalizedError)?.errorDescription { return words }
        // A plain Swift error describes itself better than the sentence that the system makes up for it.
        let isPlain = type(of: error) as? NSError.Type == nil && !(error is any CustomNSError)
        return isPlain ? String(describing: error) : error.localizedDescription
    }
}

extension Failure: Codable {
    private enum Keys: CodingKey {
        case kind, peer, reason, attempts, about, id
    }

    /// What a newer version says beside the first four, and this one cannot read, is left out.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        self.init(
            try fields.decode(Kind.self, forKey: .kind), try fields.decode(String.self, forKey: .reason),
            about: try? fields.decode(About.self, forKey: .about))
        peer = try fields.decode(String.self, forKey: .peer)
        attempts = try fields.decode(Int.self, forKey: .attempts)
        id = try? fields.decode(String.self, forKey: .id)
        code = try Code.beside(decoder)
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: Keys.self)
        try fields.encode(kind, forKey: .kind)
        try fields.encode(peer, forKey: .peer)
        try fields.encode(reason, forKey: .reason)
        try fields.encode(attempts, forKey: .attempts)
        try fields.encodeIfPresent(about, forKey: .about)
        try fields.encodeIfPresent(id, forKey: .id)
        try code?.encode(beside: encoder)
    }
}

extension Failure: CustomStringConvertible, LocalizedError {
    public var description: String { peer.isEmpty ? reason : "\(peer): \(reason)" }
    public var errorDescription: String? { description }
}

/// Fails with what the system said last.
func posix(_ code: Int32 = errno) -> POSIXError {
    POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
}
