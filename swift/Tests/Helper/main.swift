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
#endif
default: fatalError("nobody knows \(arguments[1])")
}
