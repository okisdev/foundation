import Foundation

/// A failure that says who failed and why.
public struct Failure: Error, Codable, Equatable, Sendable {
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
    /// The least time to wait before trying again, when the peer named one.
    public let retryAfter: Duration?
    /// The peer does not let this person see it, or do it. It stays in this program and is not part of the JSON.
    public let isDenied: Bool
    /// The peer was asked too often. It stays in this program and is not part of the JSON.
    public let isBusy: Bool

    private enum CodingKeys: CodingKey {
        case kind, peer, reason, attempts
    }

    public init(
        _ kind: Kind, _ reason: String, retryAfter: Duration? = nil, isDenied: Bool = false, isBusy: Bool = false
    ) {
        self.kind = kind
        self.isDenied = isDenied
        self.isBusy = isBusy
        self.reason = String(reason.prefix(Self.longestReason))
        self.retryAfter = retryAfter
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(try fields.decode(Kind.self, forKey: .kind), try fields.decode(String.self, forKey: .reason))
        peer = try fields.decode(String.self, forKey: .peer)
        attempts = try fields.decode(Int.self, forKey: .attempts)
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

    /// The same failure, of a person who may not see or do this.
    var denied: Failure {
        Failure(kind, reason, retryAfter: retryAfter, isDenied: true, isBusy: isBusy).by(peer, attempts: attempts)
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

extension Failure: CustomStringConvertible, LocalizedError {
    public var description: String { peer.isEmpty ? reason : "\(peer): \(reason)" }
    public var errorDescription: String? { description }
}

/// Fails with what the system said last.
func posix(_ code: Int32 = errno) -> POSIXError {
    POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
}
