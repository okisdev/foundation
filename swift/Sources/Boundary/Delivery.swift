import Foundation
import Synchronization

private let firstWait: Int64 = 1000
private let longestWait = Duration.seconds(3600)
/// The longest wait that a peer can name.
private let longestNamed = Duration.seconds(86_400)

/// Something that has to arrive, and what became of it so far. Its times are milliseconds since 1970, because they outlive the program.
public struct Parcel<Item: Sendable>: Sendable {
    /// The same for every try, so that the receiver can tell a repeat. Send it along.
    public let id: String
    public let item: Item
    /// When it was handed in. The time it may be tried in all counts from here.
    public var since: Int64
    /// When it is tried next.
    public var due: Int64
    /// How often it was tried.
    public var tries = 0
    /// A try has begun, and nobody has written down how it ended.
    public var isUnderWay = false
    /// Why it did not arrive.
    public var failure: Failure?
    /// Nobody tries it any more, until somebody looks at it.
    public var isLost = false

    /// A parcel that waits for its first try. Save it in the same transaction as what caused it.
    public init(_ item: Item, id: String = UUID().uuidString) {
        self.id = id
        self.item = item
        since = Time.date
        due = since
    }
}

extension Parcel: Encodable where Item: Encodable {}
extension Parcel: Decodable where Item: Decodable {}
extension Parcel: Equatable where Item: Equatable {}

/// Where parcels wait. ``Outbox`` is one in any ``Slot``. An app that has a database keeps them there, beside what causes them.
public protocol Shelf<Item>: Sendable {
    associatedtype Item: Sendable

    /// Names it in failures.
    var name: String { get }
    /// The parcel with the earliest `due` of those that are not lost.
    func next() async throws -> Parcel<Item>?
    /// Replaces the parcel with this id if it has still been tried this often and is not lost, in one step that no other program can come between, and returns whether it did.
    func save(_ parcel: Parcel<Item>, ifTries tries: Int) async throws -> Bool
    /// Removes the parcel with this id if it has still been tried this often.
    func remove(_ id: String, ifTries tries: Int) async throws
}

/// Makes one pass over what waits, away from the actor of the caller, because an ``Outbox`` waits for the disk, and sends each parcel that is due, one after another. Returns the time until the next one is due, or nothing when none waits.
///
/// Each try is written down before it is made, so several programs can make passes over one shelf. A parcel that arrived is removed at once. A refusal and an answer that is too large give it up, and so does the end of its time. Anything else is tried again later.
///
/// ```swift
/// let next = try await deliver(outbox, to: "the server", within: .seconds(10), lasts: .seconds(86_400)) { parcel in
///     try await send(parcel.item, id: parcel.id)
/// }
/// ```
///
/// - Parameters:
///   - peer: Who gets them. The failure of a try names it, and so does the record of a parcel that is given up, see ``Log``.
///   - within: How long one try may take.
///   - lasts: How long a parcel is tried in all.
///   - send: Returns once the parcel has arrived.
@discardableResult
@concurrent
public func deliver<Place: Shelf>(
    _ shelf: Place, to peer: String, within: Duration, lasts: Duration,
    _ send: @escaping @Sendable (Parcel<Place.Item>) async throws -> Void
) async throws(Failure) -> Duration? {
    do {
        var missed: (id: String, tries: Int)?
        while true {
            try Task.checkCancellation()
            guard var parcel = try await shelf.next() else { return nil }
            let now = Time.date
            let left = parcel.due - now
            // One that waits for longer than it ever should was written down before the clock was set back.
            if left > 0, left <= longestNamed.milliseconds + within.countable { return .milliseconds(left) }
            if parcel.since > now { parcel.since = now }
            let end = parcel.since + lasts.countable
            let tries = parcel.tries

            if parcel.isUnderWay, now > end {
                // It ended its program, and there is no time left to find out whether it does so again.
                parcel.lose(Failure(.broken, "the program ended while it was sent").by(peer, attempts: tries))
                if try await shelf.save(parcel, ifTries: tries) { parcel.recordLoss() }
                continue
            }
            let before = parcel
            parcel.tries += 1
            parcel.isUnderWay = true
            let wait = backoff(parcel.tries, first: firstWait, longest: longestWait)
            // When this program ends now, another one tries it after that.
            parcel.due = now + within.countable + wait.milliseconds
            guard try await shelf.save(parcel, ifTries: tries) else {
                if let missed, missed == (parcel.id, tries) {
                    throw Failure(.broken, "\(parcel.id) stays as it is and cannot be saved")
                }
                missed = (parcel.id, tries)
                continue
            }
            do {
                let current = parcel
                try await call(peer, within: within) { _ in try await send(current) }
            } catch {
                if Task.isCancelled {
                    // Whoever wanted this pass has gone, which says nothing about the parcel. In a task of its own, because this one is over.
                    let tried = parcel.tries
                    await spawn { [before] in _ = try? await shelf.save(before, ifTries: tried) }.value
                    throw CancellationError()
                }
                parcel.isUnderWay = false
                parcel.due = Time.date + max(wait, min(error.retryAfter ?? .zero, longestNamed)).milliseconds
                if error.kind == .refused || error.kind == .tooLarge || parcel.due > end {
                    parcel.lose(error)
                } else {
                    parcel.failure = error.stored
                }
                if try await shelf.save(parcel, ifTries: parcel.tries), parcel.isLost { parcel.recordLoss() }
                continue
            }
            try await shelf.remove(parcel.id, ifTries: parcel.tries)
        }
    } catch {
        throw Failure(error).by(shelf.name)
    }
}

extension Parcel {
    fileprivate mutating func lose(_ failure: Failure) {
        (isLost, isUnderWay) = (true, false)
        self.failure = failure.stored
    }

    /// Only by the one who saved that it is lost, so that it is recorded once.
    fileprivate func recordLoss() {
        Log.error(
            "delivery", "it was never delivered", with: ["tries": .number(tries)], private: ["id": .text(id)],
            failure: failure)
    }

    /// Lets a parcel that was given up wait again, with its full time.
    public mutating func again() {
        (since, due) = (Time.date, Time.date)
        (tries, isUnderWay, failure, isLost) = (0, false, nil, false)
    }
}

/// Parcels in one place, for an app without a database.
///
/// ```swift
/// let outbox = try Outbox<Message>(FileSlot(url), room: 1000)
/// try outbox.add(message)
/// ```
///
/// Several programs can share the place, but nothing keeps them apart at the very same moment, so that a save which meets another one is refused.
public final class Outbox<Item: Stored>: Shelf {
    private struct Kept: Stored {
        static var version: Int { Item.version }
        var parcels: [Parcel<Item>] = []

        static func step(from version: Int, _ data: Any) throws -> Any {
            guard let fields = data as? [String: Any], let parcels = fields["parcels"] as? [[String: Any]] else {
                throw Failure(.refused, "it holds something else than parcels")
            }
            return [
                "parcels": try parcels.map { parcel in
                    var parcel = parcel
                    if let item = parcel["item"] { parcel["item"] = try Item.step(from: version, item) }
                    return parcel
                }
            ]
        }
    }

    public let name: String
    private let room: Int
    private let store: Store<Kept>
    private let turn = Mutex(())

    /// - Parameter room: How many parcels fit, those that were given up included.
    public init(_ slot: any Slot, room: Int) throws(Failure) {
        precondition(room > 0, "an outbox needs room for one parcel")
        name = slot.name
        self.room = room
        store = try Store(slot, initial: Kept())
    }

    /// Where the old data is, when it could not be read. Tell the person, because it may be the only copy.
    public var setAside: String? { store.setAside }

    /// Those that wait.
    public var waiting: [Parcel<Item>] { store.value.parcels.filter { !$0.isLost } }

    /// Those that were given up. Show them, because nobody tries them any more.
    public var lost: [Parcel<Item>] { store.value.parcels.filter(\.isLost) }

    /// Saves something that has to arrive. An item with the id of one that waits is the same one. When that one was given up it is refused, so that nobody takes it for sent.
    public func add(_ item: Item, id: String = UUID().uuidString) throws(Failure) {
        try change { [room] parcels in
            if let same = parcels.first(where: { $0.id == id }) {
                if same.isLost { throw Failure(.refused, "one with this id was given up, and it is still here") }
                return
            }
            guard parcels.count < room else {
                throw Failure(.unavailable, "its room for \(room) items is taken")
            }
            parcels.append(Parcel(item, id: id))
        }
    }

    /// Tries a parcel again that was given up, with its full time.
    public func again(_ id: String) throws(Failure) {
        try change { parcels in
            for index in parcels.indices where parcels[index].id == id && parcels[index].isLost {
                parcels[index].again()
            }
        }
    }

    public func remove(_ id: String) throws(Failure) { try change { $0.removeAll { $0.id == id } } }

    public func next() throws(Failure) -> Parcel<Item>? {
        try change { _ in }
        // `min` answers the first of several, which is the one that was added first.
        return waiting.min { $0.due < $1.due }
    }

    public func save(_ parcel: Parcel<Item>, ifTries tries: Int) throws(Failure) -> Bool {
        var isSaved = false
        try change { parcels in
            guard let index = parcels.firstIndex(where: { $0.id == parcel.id && $0.tries == tries && !$0.isLost })
            else { return }
            parcels[index] = parcel
            isSaved = true
        }
        return isSaved
    }

    public func remove(_ id: String, ifTries tries: Int) throws(Failure) {
        try change { $0.removeAll { $0.id == id && $0.tries == tries } }
    }

    /// Changes what is stored now, whoever stored it.
    private func change(_ change: (inout [Parcel<Item>]) throws -> Void) throws(Failure) {
        do {
            try turn.withLock { _ in
                try store.reload(initial: Kept())
                var kept = store.value
                try change(&kept.parcels)
                if kept != store.value { try store.set(kept) }
            }
        } catch {
            throw Failure(error).by(name)
        }
    }
}

/// The periods that have ended since the last one that was done, the oldest first. Do each of them by itself, and write down its start when it is done.
///
/// ```swift
/// for day in periods(done: last, now: .now, every: .seconds(86_400), most: 7) { … }
/// ```
///
/// - Parameters:
///   - done: The start of the last period that was done. Without one, the newest that has ended is due.
///   - offset: When the first period starts, counted from 1970.
///   - most: How many are worth doing after a long absence. It is the newest ones that count.
public func periods(done: Date?, now: Date, every: Duration, offset: Duration = .zero, most: Int) -> [Date] {
    let (length, start) = (every.milliseconds, offset.milliseconds)
    precondition(length > 0 && most > 0, "a period takes time, and one of them is worth doing")
    func number(_ date: Date) -> Int64 {
        let time = Int64((date.timeIntervalSince1970 * 1000).rounded()) - start
        return time >= 0 ? time / length : -1
    }
    let last = number(now) - 1
    guard last >= 0 else { return [] }
    // One in the future came from a clock that was wrong.
    let known = done.flatMap { $0 <= now ? number($0) + 1 : nil }
    let first = max(known ?? last, last - Int64(min(most, 1_000_000)) + 1, 0)
    guard first <= last else { return [] }
    return (first...last).map { Date(timeIntervalSince1970: Double($0 * length + start) / 1000) }
}
