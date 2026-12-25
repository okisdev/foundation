import Foundation

/// Everything that tells one thing apart from another.
///
/// It has no `==`, because two things without a unique part can look equal and not be the same.
public struct Identity: Codable, Sendable {
    /// Whether a thing that is seen now is the one that is remembered.
    public enum Match: String, Codable, Sendable {
        case same
        case different
        /// It looks the same, and nothing about it is unique. Ask again.
        case unsure
    }

    private let parts: [String: String]
    private let unique: String?

    /// The parts that describe it, such as a port and a model, and the one that is unique, such as a serial number, when it has one.
    public init(_ parts: [String: String], unique: String?) {
        self.parts = parts
        self.unique = unique
    }

    /// Compares what is remembered with what is seen.
    public func compare(_ seen: Identity) -> Match {
        guard parts == seen.parts else { return .different }
        guard let unique, let other = seen.unique, !unique.isEmpty, !other.isEmpty else { return .unsure }
        return unique == other ? .same : .different
    }
}

/// The process at the other end of a local socket, as the operating system reports it.
public struct Caller: Equatable, Sendable {
    /// The user it runs as.
    public let user: uid_t
    /// Its process, when the system knows it. For a log, because the number can be reused.
    public let process: pid_t?

    init(user: uid_t, process: pid_t?) {
        self.user = user
        self.process = process
    }

    /// Asks the system who is at the other end of this connected socket. One that has left already is `refused`, which says nothing about the socket that listens.
    public init(of socket: Int32) throws(Failure) {
        var (user, group) = (uid_t(), gid_t())
        guard getpeereid(socket, &user, &group) == 0 else {
            if [ENOTCONN, ECONNRESET, EINVAL].contains(errno) {
                throw Failure(.refused, "it left before anybody asked who it was")
            }
            throw Failure(posix())
        }
        var process = pid_t()
        var size = socklen_t(MemoryLayout<pid_t>.size)
        let isKnown = getsockopt(socket, SOL_LOCAL, LOCAL_PEERPID, &process, &size) == 0
        self.init(user: user, process: isKnown ? process : nil)
    }

    /// Refuses everyone but this user, usually the one that the service runs as.
    public func mustBe(_ owner: uid_t = geteuid()) throws(Failure) {
        guard user == owner else {
            throw Failure(.refused, "user \(user) is not user \(owner), who owns this service")
        }
    }
}

/// Admits a caller by the token it brings. `check` answers what the token says, or nothing when it does not count here. `peer` is the provider that issues the tokens.
///
/// A token that does not count is `refused`. When `check` throws, nobody knows whether the token is good, and the failure is `unavailable`.
public func accept<Claims>(_ peer: String, check: () async throws -> Claims?) async throws(Failure) -> Claims {
    let claims: Claims?
    do { claims = try await check() } catch { throw Failure(.unavailable, Failure(error).description).by(peer) }
    guard let claims else { throw Failure(.refused, "the token does not count here").by(peer) }
    return claims
}
