import Dispatch
import Network

// A watch keeps apps away from its network. It says that there is none, also while requests work.
#if !os(watchOS)
#if canImport(UIKit)
import UIKit
#endif

/// The two codes of the standard, for what is missing on every platform. An app that has words for them names them in its own.
private enum Gap: String, FailureCode {
    case noNetwork = "no_network"
    case inBackground = "in_background"
}

extension Need {
    /// A network. One that is there can still fail to reach a server, and that is a failure of the call. Until the system says something else, there is one. While it is missing, the code is `no_network`.
    public static func network() -> Need {
        let need = Need()
        let failure = Failure(.unavailable, "no network", code: Gap.noNetwork)
        let monitor = NWPathMonitor()
        // It reports for as long as somebody has the need.
        monitor.pathUpdateHandler = { [weak need, weak monitor] path in
            guard let need else { return monitor?.cancel() ?? () }
            if path.status == .unsatisfied { need.isMissing(failure) } else { need.isThere() }
        }
        monitor.start(queue: DispatchQueue(label: "foundation.network"))
        return need
    }

    #if canImport(UIKit)
    /// An app that a person has open. In the background the system freezes the app and closes its connections.
    ///
    /// The moments in which an app is only covered, by the app switcher or a call that rings, do not count. While it is missing, the code is `in_background`.
    @MainActor
    @available(iOSApplicationExtension, unavailable)
    public static func foreground() -> Need {
        let need = Need()
        let failure = Failure(.unavailable, "the app is in the background", code: Gap.inBackground)
        if UIApplication.shared.applicationState == .background { need.isMissing(failure) }
        let center = NotificationCenter.default
        // The need of an app lives as long as the app, and so do these.
        _ = center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) {
            _ in
            need.isMissing(failure)
        }
        _ = center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) {
            _ in
            need.isThere()
        }
        return need
    }
    #endif
}
#endif
