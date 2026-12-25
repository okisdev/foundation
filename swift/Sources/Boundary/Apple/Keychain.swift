import Foundation
import Security

/// An item of the keychain that holds one stored value, such as a ``Login``. The person has to have unlocked the device once since it started.
///
/// The item cannot be brought to another device, not with a backup either, because two devices with one login would spend its refresh token twice, and the provider can end the login for that. One that was stored without this keeps moving until the next write. The login keychain of a Mac has no such setting.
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

    /// What a write sets, also on an item from before, which can still be one that moves to other devices.
    func attributes(_ data: Data) -> [CFString: Any] {
        // The login keychain does not know the second one.
        isShared
            ? [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
            : [kSecValueData: data]
    }

    private func write(_ data: Data, to account: String) throws {
        let attributes = attributes(data)
        // swiftlint:disable:next boundary_keychain - this is the way through
        let status = SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        guard status == errSecItemNotFound else { return try check(status) }
        let item = query(account).merging(attributes) { $1 }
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
