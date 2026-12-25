import Boundary
import Foundation

struct Name: Stored {
    static let version = 2
    var name: String
}

/// What a test needs a process of its own for.
let arguments = CommandLine.arguments
switch arguments[1] {
case "save":
    // Saves one of two long names after the other without a pause, until somebody kills it.
    let store = try Store(FileSlot(URL(filePath: arguments[2])), initial: Name(name: "new"))
    let names = ["a", "b"].map { String(repeating: $0, count: Int(arguments[3])!) }
    while true { for name in names { try store.set(Name(name: name)) } }
#if os(macOS)
case "ignore":
    // Runs a program that fails, in a process that does not want to hear how its children end.
    signal(SIGCHLD, SIG_IGN)
    do {
        _ = try await Program("sh", ["-c", "exit 3"]).run(within: .seconds(60), limit: 9)
        print("success")
    } catch {
        print(error.kind.rawValue)
    }
case "talk":
    // The other end of a link, over its input and output.
    let link = try await Link(
        "the parent", over: LineWire.standard(limit: 1_000_000), versions: [1, 2], within: .seconds(60),
        quiet: .seconds(60), catchUp: nil,
        answer: { question in
            if question == "die" {
                try? FileHandle.standardError.write(contentsOf: Data("no memory left".utf8))
                exit(3)
            }
            if question == "secret" { throw Failure(.refused, "only the owner may ask this", isDenied: true) }
            return ["heard": question]
        }, news: nil)
    try await link.tell("ready", within: .seconds(60))
    try? await link.ended()
case "leave":
    // Gives up on a program that ignores it, and ends.
    let program = Program("sh", ["-c", "trap '' TERM; while :; do sleep 0.1; done", arguments[2]])
    do { _ = try await program.run(within: .milliseconds(300), limit: 9) } catch { print(error.kind.rawValue) }
#endif
default: fatalError("nobody knows \(arguments[1])")
}
