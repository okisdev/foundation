import Foundation
import Security

/// An item of the keychain that holds one stored value, such as a ``Login``. The person has to have unlocked the device once since it started.
///
/// A keychain can ask the person for a password, and blocks its thread until there is an answer.
public struct KeychainSlot: Slot {
    private let service: String
    private let account: String
    private let group: String?
    private let isShared: Bool

    /// - Parameters:
    ///   - group: The access group, for an item that an app shares with its extensions.
    ///   - isDataProtection: Uses the keychain that iOS has too. On a Mac that needs an app that is signed with an entitlement for it. The other one is the login keychain.
    public init(service: String, account: String, group: String? = nil, isDataProtection: Bool = true) {
        self.service = service
        self.account = account
        self.group = group
        isShared = isDataProtection
    }

    public var name: String { "the keychain item \(service), \(account)" }

    public func read() throws -> Data? {
        var query = query(account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound { return nil }
        try check(status)
        return found as? Data
    }

    public func write(_ data: Data) throws { try write(data, to: account) }

    public func setAside() throws -> String {
        let aside = try freeName(for: account) { name in
            let status = SecItemCopyMatching(query(name) as CFDictionary, nil)
            if status != errSecItemNotFound { try check(status) }
            return status == errSecSuccess
        }
        try write(try read() ?? Data(), to: aside)
        try check(SecItemDelete(query(account) as CFDictionary))
        return aside
    }

    private func write(_ data: Data, to account: String) throws {
        let change = [kSecValueData: data] as CFDictionary
        // swiftlint:disable:next boundary_keychain - this is the way through
        let status = SecItemUpdate(query(account) as CFDictionary, change)
        guard status == errSecItemNotFound else { return try check(status) }
        var item = query(account)
        item[kSecValueData] = data
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlock
        // swiftlint:disable:next boundary_keychain - this is the way through
        try check(SecItemAdd(item as CFDictionary, nil))
    }

    private func query(_ account: String) -> [CFString: Any] {
        var query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: isShared,
        ]
        if let group { query[kSecAttrAccessGroup] = group }
        return query
    }

    private func check(_ status: OSStatus) throws {
        guard status != errSecSuccess else { return }
        let words = SecCopyErrorMessageString(status, nil) as String? ?? "keychain error \(status)"
        let isPassing = [errSecInteractionNotAllowed, errSecNotAvailable, errSecIO].contains(status)
        throw Failure(isPassing ? .unavailable : .refused, words)
    }
}
