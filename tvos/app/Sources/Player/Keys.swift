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

    /** What came of asking a key to sign. */
    enum Signing: Equatable {
        /** The signature as raw r || s. */
        case signed(Data)
        /** There is no such key, or what is kept under its handle is none. */
        case noKey
        /** The keychain could not be read, for now at least: the key may well be there. */
        case unreadable(OSStatus)
    }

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

    /** Signs `data`'s SHA-256 digest with the key `handle`. */
    static func sign(_ handle: String, _ data: Data) -> Signing {
        var q = query(handle)
        q[kSecReturnData] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &found)
        return signing(status, found as? Data, data)
    }

    /** What the keychain's answer to a search for a key, `status` and the key `raw`, comes to for signing `data`. */
    static func signing(_ status: OSStatus, _ raw: Data?, _ data: Data) -> Signing {
        switch status {
        case errSecSuccess:
            guard let raw, let key = try? P256.Signing.PrivateKey(rawRepresentation: raw) else { return .noKey }
            guard let signature = try? key.signature(for: data) else { return .unreadable(errSecInternalError) }
            return .signed(signature.rawRepresentation)
        case errSecItemNotFound: return .noKey
        default: return .unreadable(status)
        }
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
