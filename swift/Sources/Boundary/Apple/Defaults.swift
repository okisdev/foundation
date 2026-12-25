import Foundation

/// An entry of the user defaults that holds one stored value.
public struct DefaultsSlot: Slot {
    private let key: String
    private let suite: String?

    /// - Parameter suite: The app group, for an entry that an app shares with its extensions.
    public init(_ key: String, suite: String? = nil) {
        self.key = key
        self.suite = suite
    }

    public var name: String { key }

    public func read() throws -> Data? {
        let defaults = try defaults()
        guard let found = defaults.object(forKey: key) else {
            #if !os(macOS)
            try checkUnlocked()
            #endif
            return nil
        }
        // Something that is no data is not nothing. As it is no JSON either, it is set aside.
        return found as? Data ?? Data()
    }

    public func write(_ data: Data) throws { try defaults().set(data, forKey: key) }

    public func setAside() throws -> String {
        let defaults = try defaults()
        let aside = freeName(for: key) { defaults.object(forKey: $0) != nil }
        defaults.set(defaults.object(forKey: key), forKey: aside)
        defaults.removeObject(forKey: key)
        return aside
    }

    #if !os(macOS)
    /// Until the person unlocks a device that has just started, the system answers that there is nothing. Its file is there and cannot be opened.
    private func checkUnlocked() throws {
        let home: URL? =
            if let suite {
                FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: suite)
            } else {
                URL(filePath: NSHomeDirectory())
            }
        guard let home, let domain = suite ?? Bundle.main.bundleIdentifier else { return }
        let file = open(home.appending(path: "Library/Preferences/\(domain).plist").path, O_RDONLY | O_CLOEXEC)
        if file >= 0 {
            close(file)
        } else if errno == EPERM || errno == EACCES {
            throw Failure(.unavailable, "the device has not been unlocked since it started")
        }
    }
    #endif

    private func defaults() throws -> UserDefaults {
        guard let suite else { return .standard }
        guard let defaults = UserDefaults(suiteName: suite) else {
            throw Failure(.refused, "there are no user defaults for \(suite)")
        }
        return defaults
    }
}
