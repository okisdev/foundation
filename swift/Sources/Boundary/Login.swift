import Dispatch
import Synchronization

/// The service that signs people in, and how to talk to it.
public protocol LoginProvider: Sendable {
    /// What a login consists of: at least an access token, when that ends, and a refresh token.
    associatedtype Credentials: Stored

    /// How long the access token still lasts, and zero once it has ended.
    func left(_ login: Credentials) -> Duration

    /// Spends the refresh token for a new login.
    ///
    /// An error says nothing about the login, which stays. Only ``Refreshed/over`` ends it, so answer that only when the provider itself refuses the login, such as with `invalid_grant`.
    func refresh(_ login: Credentials) async throws -> Refreshed<Credentials>

    /// Tells the provider that the login has ended.
    func end(_ login: Credentials) async throws
}

/// What a provider makes of a refresh token.
public enum Refreshed<Credentials: Sendable>: Sendable {
    /// The login that takes the place of the old one.
    case login(Credentials)
    /// The provider has ended the login. The person has to sign in again.
    case over
}

/// The one login of an app.
///
/// Whatever has begun is finished, also when nobody waits for it any more, because the provider may already have taken the old token. Only the end of the process cuts it off, so call ``close()`` before that.
///
/// The place is read again before a token is spent, so that a login which another process has refreshed is found. Two processes are not kept apart when one refreshes at the moment the other refreshes or signs out.
///
/// ```swift
/// let login = try await Login("Example", provider, in: KeychainSlot(service: "app.example", account: "login"),
///     within: .seconds(10), early: .seconds(300))
/// guard let current = try await login.current() else { … }
/// ```
public final class Login<Provider: LoginProvider>: Sendable {
    public typealias Credentials = Provider.Credentials

    private enum Outcome {
        case answer(Result<Credentials?, Failure>)
        /// Another login took its place, so ask again.
        case replaced
        /// The person signed out meanwhile, and this is what the provider said to that.
        case ended(Failure?)
    }

    /// A refresh that is under way.
    private final class Refresh: Sendable {
        let outcome = Once<Outcome>()
        let isSignedOut = Mutex(false)
    }

    private struct Held {
        /// What the place holds.
        var login: Credentials?
        /// What a refresh of that login brought back and the place did not take.
        var unsaved: Credentials?
        /// A service refused the access token of that login.
        var isRefused = false
        var refresh: Refresh?
    }

    private enum Next {
        case answer(Credentials?)
        case wait(Refresh)
    }

    private let peer: String
    private let provider: Provider
    private let within: Duration
    private let early: Duration
    private let store: Store<Credentials?>
    /// Only touched on the queue. A keychain can ask the person for a password, and blocks until there is an answer.
    private let held: Mutex<Held>
    private let queue = DispatchQueue(label: "foundation.login", qos: .userInitiated)
    /// How much is under way that nobody may wait for.
    private let running = Latest(0)

    /// Reads the place.
    ///
    /// - Parameters:
    ///   - peer: The provider, in words a person knows.
    ///   - within: How long one request to the provider, and one change of the place, may take.
    ///   - early: A login whose access token has less time left than this is refreshed before it is used.
    public init(
        _ peer: String, _ provider: Provider, in slot: any Slot, within: Duration, early: Duration
    ) async throws(Failure) {
        self.peer = peer
        self.provider = provider
        self.within = within
        self.early = early
        let opened = Once<Result<Store<Credentials?>, Failure>>()
        Time.ticker.block(on: queue) {
            opened.settle(Result { () throws(Failure) in try Store(slot, initial: nil) })
        }
        guard let result = await opened.wait(within: within) else { throw Self.silent().by(peer) }
        store = try result.get()
        held = Mutex(Held(login: store.value))
    }

    /// Where the old data is, when it could not be read as a login. It can still hold tokens.
    public var setAside: String? { store.setAside }

    /// The login with an access token that lasts, refreshed first when it is due, or nothing when nobody is signed in.
    ///
    /// An outage leaves the login in use until its access token ends, and is a failure after that. Only the provider ends a login.
    public func current() async throws(Failure) -> Credentials? { try await usable(insteadOf: nil) }

    /// The login to use in place of one whose access token a service refused, although it had time left.
    ///
    /// It is refreshed first, unless that happened already. During an outage this fails, and so does ``current()``, because the refused token is of no use. Ask once for each refusal: a service that refuses the new token too refuses the person and not the token.
    public func current(insteadOf refused: Credentials) async throws(Failure) -> Credentials? {
        try await usable(insteadOf: refused)
    }

    private func usable(insteadOf refused: Credentials?) async throws(Failure) -> Credentials? {
        // Only the first time, because what comes after that is another login.
        var refused = refused
        while true {
            let next = try await named { [refused] () async throws(Failure) in
                try await change { me, held in
                    if let refused, held.login == refused { held.isRefused = true }
                    return try me.next(&held)
                }
            }
            refused = nil
            switch next {
            case .answer(let login): return login
            case .wait(let refresh):
                // Two requests to the provider at most, and a change of the place after each.
                guard let outcome = await refresh.outcome.wait(within: within * 5) else { throw late() }
                if case .answer(let answer) = outcome {
                    return try await named { () throws(Failure) in try answer.get() }
                }
            }
        }
    }

    /// Stores the login of a person who has just signed in, in place of the one before.
    public func signIn(_ login: Credentials) async throws(Failure) {
        try await named { () async throws(Failure) in
            try await change { me, held in
                _ = try me.look(&held)
                try me.keep(login, &held)
            }
        }
    }

    /// Forgets the login, and then ends it at the provider.
    ///
    /// When only the second fails, nobody is signed in here any more. When the first fails, the login stays.
    public func signOut() async throws(Failure) {
        let ended = Once<Failure?>()
        finish { ended.settle(await $0.signedOut()) }
        // The place, a refresh that is under way, and the provider.
        guard let failure = await ended.wait(within: within * 6) else { throw late() }
        if let failure { throw failure.by(peer) }
    }

    /// Waits for everything that has begun. Call it before the process ends, because a refresh that is cut off loses the login.
    public func close() async {
        // In a task of its own, because there is just as much to wait for when the one of the caller is cancelled.
        await spawn { [running] in
            var seen: UInt64?
            while running.value > 0 { seen = await running.after(seen, within: .seconds(60)).number }
        }.value
    }

    private static func silent() -> Failure { Failure(.timeout, "the place that keeps the login does not answer") }

    private func late() -> Failure {
        (Task.isCancelled ? Failure(.cancelled, "the caller went away") : Self.silent()).by(peer)
    }

    private func named<Value>(_ step: () async throws(Failure) -> Value) async throws(Failure) -> Value {
        do { return try await step() } catch { throw error.by(peer) }
    }

    /// Makes one change to what is held. Once it has begun it ends, whether or not anybody waits, so that the place and the memory of it agree.
    private func change<Value: Sendable>(
        _ step: @escaping @Sendable (Login, inout Held) throws -> Value
    ) async throws(Failure) -> Value {
        guard let result = await begin(step).wait(within: within) else { throw late() }
        return try result.get()
    }

    private func begin<Value: Sendable>(
        _ step: @escaping @Sendable (Login, inout Held) throws -> Value
    ) -> Once<Result<Value, Failure>> {
        let done = Once<Result<Value, Failure>>()
        count(1)
        Time.ticker.block(on: queue) { [self] in
            let result = Result { try held.withLock { try step(self, &$0) } }
            done.settle(result.mapError { Failure($0) })
            count(-1)
        }
        return done
    }

    /// Runs something to its end. A caller that goes away would otherwise take a token with it that the provider has already spent.
    private func finish(_ work: @escaping @concurrent @Sendable (Login) async -> Void) {
        count(1)
        spawn { [self] in
            await work(self)
            count(-1)
        }
    }

    private func count(_ change: Int) { running.update { $0 += change } }

    // MARK: On the queue

    /// Finds what another process stored in the meantime, and returns whether there was something. What is under way here was made for the login before that.
    private func look(_ held: inout Held) throws -> Bool {
        try store.reload(initial: nil)
        let found = store.value
        guard found != held.login else { return false }
        held = Held(login: found)
        return true
    }

    /// Whatever is under way was made for the login before this one.
    private func keep(_ login: Credentials?, _ held: inout Held) throws {
        try store.set(login)
        held = Held(login: login)
    }

    private func isDue(_ held: Held) -> Bool {
        held.unsaved != nil || held.isRefused || held.login.map { provider.left($0) <= early } ?? false
    }

    private func next(_ held: inout Held) throws -> Next {
        if held.login == nil || isDue(held) { _ = try look(&held) }
        guard let login = held.login, isDue(held) else { return .answer(held.login) }
        if let refresh = held.refresh { return .wait(refresh) }
        let refresh = Refresh()
        held.refresh = refresh
        let unsaved = held.unsaved
        finish { refresh.outcome.settle(await $0.outcome(of: refresh, login, unsaved)) }
        return .wait(refresh)
    }

    // MARK: Off the queue

    /// Gets a new login for the one that is due, and keeps it. One that has already ended when it arrives is refreshed once more.
    private func outcome(of refresh: Refresh, _ due: Credentials, _ unsaved: Credentials?) async -> Outcome {
        if let unsaved { return await kept(.success(.login(unsaved)), refresh, due, isSaved: false, isLast: true)! }
        let first = await ask { try await $0.refresh(due) }
        if let end = await kept(first, refresh, due, isSaved: true, isLast: false) { return end }
        guard case .success(.login(let ended)) = first else { return .replaced }
        let second = await ask { try await $0.refresh(ended) }
        return await kept(second, refresh, ended, isSaved: true, isLast: true)!
    }

    /// Keeps what a refresh of `login` brought back. Nothing means that it has ended already and is the one to refresh now, which happens only when this was not the last try.
    private func kept(
        _ refreshed: Result<Refreshed<Credentials>, Failure>, _ refresh: Refresh, _ login: Credentials, isSaved: Bool,
        isLast: Bool
    ) async -> Outcome? {
        let newest: Credentials? =
            switch refreshed {
            case .success(.login(let new)): new
            case .success(.over): nil
            case .failure: login
            }
        // Without a deadline, because what came back must not be lost while the place is busy.
        let result = await begin { me, held throws -> Outcome? in
            guard held.refresh === refresh else { return .replaced }
            held.refresh = nil
            // Before the place has a chance to fail.
            if case .success(.login(let new)) = refreshed { held.unsaved = new }
            if try me.look(&held) { return .replaced }
            switch refreshed {
            case .success(.login(let new)):
                try me.keep(new, &held)
                // One from before can be due again by now.
                if !isSaved { return .replaced }
                if me.provider.left(new) > .zero { return .answer(.success(new)) }
                if isLast { return .answer(.failure(Failure(.broken, "the login it gave had already ended"))) }
                held.refresh = refresh
                return nil
            case .success(.over):
                try me.keep(nil, &held)
                return .answer(.success(nil))
            case .failure(let failure):
                let isUsable = !held.isRefused && me.provider.left(login) > .zero
                return .answer(isUsable ? .success(held.login) : .failure(failure))
            }
        }.wait()
        switch result {
        case .success(.replaced?) where refresh.isSignedOut.withLock { $0 }:
            guard let newest else { return .ended(nil) }
            return .ended(await end(newest))
        case .success(let outcome): return outcome
        case .failure(let failure): return .answer(.failure(failure))
        }
    }

    private func signedOut() async -> Failure? {
        let forgotten = await begin { me, held throws -> (Refresh?, Credentials?) in
            _ = try me.look(&held)
            let (refresh, newest) = (held.refresh, held.unsaved ?? held.login)
            if held.login != nil { try me.keep(nil, &held) }
            refresh?.isSignedOut.withLock { $0 = true }
            return (refresh, newest)
        }.wait()
        switch forgotten {
        case .failure(let failure): return failure
        case .success((let refresh?, _)):
            // The refresh ends the token that it brings back.
            if case .ended(let failure) = await refresh.outcome.wait() { return failure }
            return nil
        case .success((nil, let newest)):
            guard let newest else { return nil }
            return await end(newest)
        }
    }

    private func end(_ login: Credentials) async -> Failure? {
        if case .failure(let failure) = await ask({ try await $0.end(login) }) { return failure }
        return nil
    }

    private func ask<Value: Sendable>(
        _ request: @escaping @Sendable (Provider) async throws -> Value
    ) async -> Result<Value, Failure> {
        do {
            return .success(try await call(peer, within: within) { [provider] _ in try await request(provider) })
        } catch {
            return .failure(error)
        }
    }
}
