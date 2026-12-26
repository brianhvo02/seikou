// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation

/** Writes a line to the app's log. An address or a token in it is left out, whoever wrote the line. */
func say(_ line: String) {
    var text = line
    for (secret, shown) in [("(?i)\\b(https?|wss?)://[^\\s\"'<>]+", "<address>"), ("(?i)\\bbearer\\s+\\S+", "<token>"), ("([?&]t=)[^&\\s]+", "$1<token>")] {
        text = text.replacingOccurrences(of: secret, with: shown, options: .regularExpression)
    }
    print(text)
    fflush(stdout)
}
