import SwiftUI

/// Deterministic avatar color for a username, ported from the web client's `avatarColor`.
enum AvatarColor {
    private static let palette: [Color] = [
        Color(hex: 0xE06C75), // soft red
        Color(hex: 0xE5C07B), // warm yellow
        Color(hex: 0x98C379), // green
        Color(hex: 0x56B6C2), // cyan
        Color(hex: 0x61AFEF), // blue
        Color(hex: 0xC678DD), // purple
        Color(hex: 0xD19A66), // orange
        Color(hex: 0xBE5046), // rust
        Color(hex: 0x7EC8E3), // sky blue
        Color(hex: 0xC3E88D), // lime
    ]

    static func color(for name: String?) -> Color {
        guard let name, !name.isEmpty else { return palette[0] }

        var hash: Int = 0
        for scalar in name.unicodeScalars {
            let code = Int(scalar.value)
            hash = code &+ ((hash &<< 5) &- hash)
        }

        let index = abs(hash) % palette.count
        return palette[index]
    }
}
