import Synchronization

/// Something outside that work cannot do without, such as a network. It is there until somebody says otherwise.
///
/// ```swift
/// let sync = Need()
/// let worker = work(quiet: .seconds(60), needs: [sync, .network()]) { run in … }
/// sync.isMissing("sync is turned off")
/// sync.isThere()
/// ```
public final class Need: Sendable {
    private struct State {
        var reason: String?
        /// How often it went missing. A gap can be over before anyone looks.
        var gaps = 0
        var listeners: [Int: @Sendable () -> Void] = [:]
        var next = 0
    }

    private let state = Mutex(State())

    public init() {}

    /// It is missing, for this reason.
    public func isMissing(_ reason: String) {
        change { state in
            if state.reason == nil { state.gaps += 1 }
            state.reason = reason
        }
    }

    public func isThere() { change { $0.reason = nil } }

    /// Why it is missing, or nothing while it is there.
    public var reason: String? { state.withLock { $0.reason } }

    var gaps: Int { state.withLock { $0.gaps } }

    private func change(_ change: (inout State) -> Void) {
        let listeners = state.withLock { state in
            let before = state.reason
            change(&state)
            return before == state.reason ? [] : Array(state.listeners.values)
        }
        listeners.forEach { $0() }
    }

    /// Calls the listener on every change, until the returned function is called.
    func subscribe(_ listener: @escaping @Sendable () -> Void) -> @Sendable () -> Void {
        let id = state.withLock { state in
            state.next += 1
            state.listeners[state.next] = listener
            return state.next
        }
        return { [self] in state.withLock { _ = $0.listeners.removeValue(forKey: id) } }
    }
}
