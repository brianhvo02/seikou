// SPDX-License-Identifier: LGPL-3.0-or-later
import CryptoKit
import Foundation
import Security

/**
 * This device's signing keys (ECDSA P-256), one for each pairing, in the keychain and on this device only. Whoever
 * asks holds a key's handle and its public half; the private half is read here to sign and goes nowhere else.
 */
enum DeviceKeys {
    private static let service = "dev.seikou.tv.device-key"

    private static func query(_ handle: String? = nil) -> [CFString: Any] {
        var q: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service]
        if let handle { q[kSecAttrAccount] = handle }
        return q
    }

    /** A new key as the JSON `{ "handle", "jwk" }`, its public half as a JWK; nil when the keychain refuses it. */
    static func make() -> String? {
        let key = P256.Signing.PrivateKey()
        let handle = UUID().uuidString
        var item = query(handle)
        item[kSecValueData] = key.rawRepresentation
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { return nil }
        let point = key.publicKey.rawRepresentation
        let jwk = ["kty": "EC", "crv": "P-256", "x": base64url(point.prefix(32)), "y": base64url(point.suffix(32))]
        guard let json = try? JSONSerialization.data(withJSONObject: ["handle": handle, "jwk": jwk]) else { return nil }
        return String(decoding: json, as: UTF8.self)
    }

    /** The signature of `data`'s SHA-256 digest as raw r || s, or nil when there is no such key. */
    static func sign(_ handle: String, _ data: Data) -> Data? {
        var q = query(handle)
        q[kSecReturnData] = true
        var found: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &found) == errSecSuccess, let raw = found as? Data,
              let key = try? P256.Signing.PrivateKey(rawRepresentation: raw) else { return nil }
        return try? key.signature(for: data).rawRepresentation
    }

    /** Deletes a key; one that is not there is ignored. */
    static func forget(_ handle: String) {
        SecItemDelete(query(handle) as CFDictionary)
    }

    /** The handle of every key. */
    static func all() -> [String] {
        var q = query()
        q[kSecMatchLimit] = kSecMatchLimitAll
        q[kSecReturnAttributes] = true
        var found: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &found) == errSecSuccess, let items = found as? [[CFString: Any]] else { return [] }
        return items.compactMap { $0[kSecAttrAccount] as? String }
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
