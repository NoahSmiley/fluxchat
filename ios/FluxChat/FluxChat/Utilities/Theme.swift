import SwiftUI

/// The desktop client's near-black palette.
enum Theme {
    static let bgPrimary = Color(hex: 0x0A0A0A)
    static let bgSecondary = Color(hex: 0x0E0E0E)
    static let bgInput = Color(hex: 0x161616)
    static let bgTertiary = Color(hex: 0x1A1A1A)
    static let border = Color(hex: 0x161616)
    static let textPrimary = Color(hex: 0xE8E8E8)
    static let textSecondary = Color(hex: 0x888888)
    static let textMuted = Color(hex: 0x555555)
    static let accent = Color(hex: 0x5884FF)
    static let danger = Color(hex: 0xFF4444)
}

extension View {
    /// A rounded panel filled with `fill` and outlined with the 1pt border color.
    func card(_ fill: Color, cornerRadius: CGFloat = 12) -> some View {
        background(RoundedRectangle(cornerRadius: cornerRadius).fill(fill))
            .overlay(RoundedRectangle(cornerRadius: cornerRadius).stroke(Theme.border, lineWidth: 1))
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}
