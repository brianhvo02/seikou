// SPDX-License-Identifier: LGPL-3.0-or-later
import CryptoKit
import Foundation
import Security

/** The device's P-256 key, kept in the keychain, for pairing with a NAS and signing its session challenges. */
enum Auth {
    private static let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.seikou.spike", kSecAttrAccount: "device-key"]

    private static func key() -> P256.Signing.PrivateKey? {
        var q = query; q[kSecReturnData] = true
        var out: CFTypeRef?
        if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data, let k = try? P256.Signing.PrivateKey(rawRepresentation: d) { return k }
        let k = P256.Signing.PrivateKey()
        var add = query; add[kSecValueData] = k.rawRepresentation; add[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemDelete(query as CFDictionary)
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess ? k : nil
    }

    private static func b64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /** The public key as the JSON of a JWK, or "" when the keychain refuses. */
    static func jwk() -> String {
        guard let raw = key()?.publicKey.rawRepresentation, raw.count == 64 else { return "" }
        return "{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":\"\(b64url(raw.prefix(32)))\",\"y\":\"\(b64url(raw.suffix(32)))\"}"
    }

    /** ECDSA over SHA-256 of the text, as base64url of r || s (what WebCrypto makes), or "". */
    static func sign(_ text: String) -> String {
        guard let k = key(), let s = try? k.signature(for: Data(text.utf8)) else { return "" }
        return b64url(s.rawRepresentation)
    }
}
