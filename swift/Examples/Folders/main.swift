/// A small app with every boundary in it but a login, because nobody signs in to it. It keeps a list of folders in existence.
///
/// What is wanted is stored first, supervised work makes it true, and whoever shows it follows the newest value. Run it with `swift run Folders`.
import Boundary
import Foundation

struct Wanted: Stored {
    static let version = 1
    var folders: Set<String> = []
}

struct Folders: World {
    let home: URL

    func list() throws -> [String: Bool] {
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        let entries = try FileManager.default.contentsOfDirectory(
            at: home, includingPropertiesForKeys: [.isDirectoryKey])
        // Something else under a wanted name stays missing, so that creating the folder says what is in its way.
        let folders = try entries.filter { try $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true }
        return Dictionary(uniqueKeysWithValues: folders.map { ($0.lastPathComponent, true) })
    }

    func apply(_ name: String, _: Bool) throws {
        try FileManager.default.createDirectory(at: home.appending(path: name), withIntermediateDirectories: false)
    }

    func remove(_ name: String) throws {
        try FileManager.default.removeItem(at: home.appending(path: name))
    }
}

func words(_ shown: Shown<[String]>) -> String {
    switch shown {
    case .off(let reason): "off: \(reason)"
    case .loading: "loading"
    case .ready(let names): "ready: \(names.joined(separator: ", "))"
    case .stale(let names, let reason): "\(names.joined(separator: ", ")) (old: \(reason))"
    case .failed(let reason): "failed: \(reason)"
    }
}

let root = FileManager.default.temporaryDirectory.appending(path: "foundation-\(UUID().uuidString)")
defer { try? FileManager.default.removeItem(at: root) }
let store = try Store(FileSlot(root.appending(path: "wanted.json")), initial: Wanted())
try store.set(Wanted(folders: ["music", "photos"]))

let shown = Latest(Shown<[String]>.loading(until: .now + 5))

/// Makes the stored wish true, again and again, and says what came of it.
let keeper = work(quiet: .seconds(5)) { run in
    let folders = Folders(home: root.appending(path: "folders"))
    while true {
        run.alive()
        let answer: Result<[String], Failure>
        do {
            let pending = try await store.reconcile(folders) { wanted in
                Dictionary(uniqueKeysWithValues: wanted.folders.map { ($0, true) })
            }
            answer = pending.values.first.map { .failure($0) } ?? .success(store.value.folders.sorted())
        } catch {
            answer = .failure(Failure(error))
        }
        shown.update { $0.settle(answer) }
        try await Task.sleep(for: .milliseconds(50))
    }
}

var seen = await shown.after(nil, within: .zero)
while case .loading = seen.value {
    seen = await shown.after(seen.number, within: .seconds(1))
    shown.update { $0.pass(to: .now) }
}
print(words(seen.value))

#if os(macOS)
// Another program sees them too.
let listed = try await Program("ls", ["folders"], directory: root).run(within: .seconds(5), limit: 1024).text()
print(listed.replacing("\n", with: ", "))
#endif
await keeper.stop(within: .seconds(1))
