import SwiftUI
import UIKit

/// DESIGN.md's tokens, as the desktop ships them (the Liminal theme). Cyan only for what you can
/// act on, what is active and who speaks; red only for errors and leaving; blue only for
/// mentions of you. Separation comes from tone steps and hairlines, not shadows.
enum Theme {
    static let bgPrimary = Color(hex: 0x090A0B)
    static let bgSecondary = Color(hex: 0x0D0E10)
    static let bgTertiary = Color(hex: 0x121316)
    static let bgHover = Color(hex: 0x191A1E)
    static let bgInput = Color(hex: 0x0F1013)
    static let border = Color(hex: 0x1C1E22)
    static let textPrimary = Color(hex: 0xEDEDEF)
    static let textSecondary = Color(hex: 0xA3A6AD)
    static let textMuted = Color(hex: 0x82858E)
    static let accent = Color(hex: 0x22D3EE)
    static let danger = Color(hex: 0xF2555A)

    static let accentSoft = accent.opacity(0.14)
    static let accentLine = accent.opacity(0.45)
    /// The accent mixed 84% into the page: a pressed primary button.
    static let accentPressed = Color(hex: 0x1EB3CA)
    static let onAccent = Color(hex: 0x031419)
    static let dangerSoft = danger.opacity(0.14)
    static let mention = Color(hex: 0x60A5FA)
    static let mentionSoft = mention.opacity(0.10)
    static let pressed = textPrimary.opacity(0.08)
    /// An avatar's face: the text color at 10% over the page.
    static let avatarFace = Color(hex: 0x202122)

    static let radius: CGFloat = 10
    static let radiusSmall: CGFloat = 6
    static let radiusMedium: CGFloat = 8
    static let radiusLarge: CGFloat = 14
}

extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}

/// Inter, the desktop's one typeface, from its variable font with the weight and optical size set
/// as the browser sets them (`font-optical-sizing: auto`: the size in points, within 14 to 32).
enum Inter {
    enum Weight: CGFloat {
        case regular = 400
        case medium = 500
        case semibold = 600
        /// Message text only: **bold** reads as a browser draws <strong>. The interface keeps to
        /// 400, 500 and 600.
        case bold = 700
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var fonts: [String: UIFont] = [:]

    static func uiFont(_ size: CGFloat, _ weight: Weight = .regular, italic: Bool = false) -> UIFont {
        let key = "\(size)-\(weight.rawValue)-\(italic)"
        lock.lock()
        defer { lock.unlock() }
        if let font = fonts[key] { return font }
        let wght = 0x7767_6874 // 'wght'
        let opsz = 0x6F70_737A // 'opsz'
        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: italic ? "InterVariableItalic" : "InterVariable",
            UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String): [
                wght: weight.rawValue,
                opsz: min(max(size, 14), 32),
            ],
        ])
        let font = UIFont(descriptor: descriptor, size: size)
        fonts[key] = font
        return font
    }

    static func font(_ size: CGFloat, _ weight: Weight = .regular, italic: Bool = false) -> Font {
        Font(uiFont(size, weight, italic: italic) as CTFont)
    }
}

/// The desktop's type steps (DESIGN.md, "Type"): size, line height and tracking.
enum TypeStep {
    /// 11/16, uppercase: section labels only.
    case label
    /// 12/16: timestamps, meta, badges.
    case xs
    /// 13/18: rows, menus, buttons, inputs.
    case sm
    /// 14/20: default UI text.
    case md
    /// 15/22: message bodies.
    case lg
    /// 18/24: panel titles.
    case xl
    /// 22/28: page titles.
    case xl2
    /// 30/36: sign-in and the channel start.
    case xl3

    var size: CGFloat {
        switch self {
        case .label: 11
        case .xs: 12
        case .sm: 13
        case .md: 14
        case .lg: 15
        case .xl: 18
        case .xl2: 22
        case .xl3: 30
        }
    }

    var leading: CGFloat {
        switch self {
        case .label, .xs: 16
        case .sm: 18
        case .md: 20
        case .lg: 22
        case .xl: 24
        case .xl2: 28
        case .xl3: 36
        }
    }

    /// In ems.
    var tracking: CGFloat {
        switch self {
        case .label: 0.06
        case .xl2: -0.01
        case .xl3: -0.02
        default: 0
        }
    }
}

extension View {
    /// Text at a type step, its line height kept by spacing between lines and half the leading
    /// above and below, as a CSS line box has.
    func type(_ step: TypeStep, _ weight: Inter.Weight = .regular) -> some View {
        let font = Inter.uiFont(step.size, step == .label ? .semibold : weight)
        let extra = max(0, step.leading - font.lineHeight)
        return self
            .font(Inter.font(step.size, step == .label ? .semibold : weight))
            .tracking(step.tracking * step.size)
            .lineSpacing(extra)
            .padding(.vertical, extra / 2)
            .textCase(step == .label ? .uppercase : nil)
    }
}
