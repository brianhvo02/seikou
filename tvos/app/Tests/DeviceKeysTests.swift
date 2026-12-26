// SPDX-License-Identifier: LGPL-3.0-or-later
import CryptoKit
import XCTest
@testable import Seikou

final class DeviceKeysTests: XCTestCase {
    private struct Made: Decodable {
        let handle: String
        let jwk: [String: String]
    }

    private func point(_ part: String?) throws -> Data {
        let base64 = try XCTUnwrap(part).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return try XCTUnwrap(Data(base64Encoded: base64 + "="))
    }

    func testAKeySignsUnderItsHandleUntilItIsForgotten() throws {
        let made = try JSONDecoder().decode(Made.self, from: Data(XCTUnwrap(DeviceKeys.make()).utf8))
        defer { DeviceKeys.forget(made.handle) }
        XCTAssertEqual(Set(made.jwk.keys), ["kty", "crv", "x", "y"]) // the public half and nothing more
        let publicKey = try P256.Signing.PublicKey(rawRepresentation: point(made.jwk["x"]) + point(made.jwk["y"]))

        let data = Data("challenge".utf8)
        guard case let .signed(signature) = DeviceKeys.sign(made.handle, data) else { return XCTFail("nothing was signed") }
        XCTAssertEqual(signature.count, 64)
        XCTAssertTrue(publicKey.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: data))
        XCTAssertTrue(DeviceKeys.all().contains(made.handle))

        DeviceKeys.forget(made.handle)
        XCTAssertEqual(DeviceKeys.sign(made.handle, data), .noKey)
        XCTAssertFalse(DeviceKeys.all().contains(made.handle))
    }

    /** Only a search that finds nothing says that the key is gone: the pairing is forgotten for that. */
    func testAKeychainThatCannotBeReadIsNotAMissingKey() {
        let data = Data("challenge".utf8)
        for status in [errSecInteractionNotAllowed, errSecNotAvailable, errSecInternalError, errSecMissingEntitlement] {
            XCTAssertEqual(DeviceKeys.signing(status, nil, data), .unreadable(status))
        }
        XCTAssertEqual(DeviceKeys.signing(errSecItemNotFound, nil, data), .noKey)
        XCTAssertEqual(DeviceKeys.signing(errSecSuccess, Data([1, 2, 3]), data), .noKey)
    }
}
