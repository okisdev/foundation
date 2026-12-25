import CryptoKit
import Foundation

/// Loads something into a file, which is there completely or not at all.
///
/// What arrives goes to a new file beside the old one, reaches the disk, and takes its name once all of it is there and the digest is right. Until then the old file stays, and a download that fails or is cancelled leaves nothing behind.
///
/// ```swift
/// try await download(URLRequest(url: url), to: file, quiet: .seconds(30), limit: 2_000_000_000, sha256: digest)
/// ```
///
/// - Parameters:
///   - quiet: The longest silence. A download has no deadline, because its size and the network decide how long it takes.
///   - limit: The largest size to accept, in bytes.
///   - sha256: The digest it has to have, as hexadecimal text, or `nil` when nobody knows it.
///   - redirects: Whether the server may name another place. Many keep their files at another host.
public func download(
    _ request: URLRequest, to file: URL, quiet: Duration, limit: Int, sha256: String?, redirects: Redirects = .follow,
    session: URLSession = .shared
) async throws(Failure) {
    let host = request.url?.host() ?? "the server"
    try await save(
        Feed(host, quiet: quiet) { hand in
            try await receive(request, accept: [], redirects: redirects, session: session, hand)
        }, to: file, limit: limit, sha256: sha256)
}

/// Away from the actor of the caller, because it waits for the disk.
@concurrent
func save(_ feed: Feed, to file: URL, limit: Int, sha256: String?) async throws(Failure) {
    defer { feed.end() }
    let path = file.path(percentEncoded: false)
    /// What goes wrong here is not the fault of whoever sends it.
    func local<Result>(_ step: () throws -> Result) throws(Failure) -> Result {
        do { return try step() } catch { throw Failure(error).by(path) }
    }
    do {
        // Before anything is asked for, so that nothing arrives without a place.
        let new = try local { try NewFile(for: path, keepsMode: true) }
        var digest = SHA256()
        var size = 0
        receiving: while true {
            switch try await feed.next() {
            case .piece(let chunk):
                size += chunk.count
                guard size <= limit else { throw tooLarge(limit) }
                digest.update(data: chunk)
                try local { try new.write(chunk) }
            case .complaint: break
            case .end(let failure, _):
                if let failure { throw failure }
                break receiving
            }
        }
        let found = digest.finalize().map { String(format: "%02x", $0) }.joined()
        guard sha256 == nil || sha256?.lowercased() == found else {
            throw Failure(.broken, "its digest is \(found) and not the one that was expected")
        }
        try Task.checkCancellation()
        try local { try new.takeName() }
    } catch {
        throw feed.named(error)
    }
}
