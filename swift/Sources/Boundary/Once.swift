import Synchronization

/// Something that comes to one end, whoever brings it there first. Any number can wait for it.
final class Once<Value: Sendable>: Sendable {
    private enum State {
        case waiting([Int: @Sendable (Value) -> Void], next: Int)
        case settled(Value)
    }

    private let state = Mutex(State.waiting([:], next: 0))

    var value: Value? {
        state.withLock { state in
            if case .settled(let value) = state { value } else { nil }
        }
    }

    /// How many wait for it.
    var waiting: Int {
        state.withLock { state in
            if case .waiting(let waiting, _) = state { waiting.count } else { 0 }
        }
    }

    /// Returns whether this was the first.
    @discardableResult
    func settle(_ value: Value) -> Bool {
        let waiting = state.withLock { state -> [@Sendable (Value) -> Void]? in
            guard case .waiting(let waiting, _) = state else { return nil }
            state = .settled(value)
            return waiting.sorted { $0.key < $1.key }.map(\.value)
        }
        waiting?.forEach { $0(value) }
        return waiting != nil
    }

    /// Returns a number for `forget`.
    @discardableResult
    func then(_ next: @escaping @Sendable (Value) -> Void) -> Int? {
        let (value, id) = state.withLock { state -> (Value?, Int?) in
            switch state {
            case .settled(let value): return (value, nil)
            case .waiting(var waiting, let id):
                waiting[id] = next
                state = .waiting(waiting, next: id + 1)
                return (nil, id)
            }
        }
        if let value { next(value) }
        return id
    }

    /// Something can be waited for again and again and never come, so whoever stops waiting takes its closure away.
    private func forget(_ id: Int?) {
        state.withLock { state in
            guard let id, case .waiting(var waiting, let next) = state else { return }
            waiting[id] = nil
            state = .waiting(waiting, next: next)
        }
    }

    /// Waits for the end, also when the task of the caller is cancelled.
    func wait() async -> Value {
        await withCheckedContinuation { continuation in then { continuation.resume(returning: $0) } }
    }

    /// Waits this long at most, and not when the task of the caller is cancelled. What it waits for goes on.
    func wait(within: Duration) async -> Value? {
        let first = Once<Value?>()
        let id = then { first.settle($0) }
        let timer = spawn { if (try? await Time.sleep(within)) != nil { first.settle(nil) } }
        defer {
            timer.cancel()
            forget(id)
        }
        return await withTaskCancellationHandler {
            await first.wait()
        } onCancel: {
            first.settle(nil)
        }
    }
}
