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
        let signature = try XCTUnwrap(DeviceKeys.sign(made.handle, data))
        XCTAssertEqual(signature.count, 64)
        XCTAssertTrue(publicKey.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: data))
        XCTAssertTrue(DeviceKeys.all().contains(made.handle))

        DeviceKeys.forget(made.handle)
        XCTAssertNil(DeviceKeys.sign(made.handle, data))
        XCTAssertFalse(DeviceKeys.all().contains(made.handle))
    }
}
