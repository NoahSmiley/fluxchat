import SwiftUI
import UIKit

/// DESIGN.md's tokens, as the desktop ships them (the Liminal theme, src/styles/base.css). Cyan
/// only for what you can act on, what is active and who speaks; red only for errors and leaving;
/// blue only for mentions of you. Separation comes from tone steps and hairlines, not shadows.
enum Theme {
    // The theme API.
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

    // Derived, as base.css derives them.
    static let accentSoft = accent.opacity(0.14)
    static let accentLine = accent.opacity(0.45)
    /// The accent mixed 84% into the page: a pressed primary button.
    static let accentPressed = Color(hex: 0x1EB3CA)
    static let onAccent = Color(hex: 0x031419)
    static let dangerSoft = danger.opacity(0.14)
    static let mention = Color(hex: 0x60A5FA)
    static let mentionSoft = mention.opacity(0.10)
    static let onMention = Color(hex: 0x04111F)
    static let selection = accent.opacity(0.28)
    static let statusOnline = Color(hex: 0x3ECF8E)
    static let statusIdle = Color(hex: 0xF5B544)
    static let statusDnd = Color(hex: 0xF2555A)
    /// `--bg-modifier-hover` and `--bg-modifier-active`: the text color at 5% and 8%, the tints of
    /// rows on base surfaces (a pressed row here, a hovered one there; the open one).
    static let modifierHover = textPrimary.opacity(0.05)
    static let modifierActive = textPrimary.opacity(0.08)
    /// A row being pressed: the active tint.
    static let pressed = modifierActive
    /// A message row's tint (`--msg-hover`), here while it is pressed or its sheet is open.
    static let messageActive = textPrimary.opacity(0.03)
    /// Your own messages (`--msg-own`, the desktop's "highlight own messages", on by default).
    static let ownMessage = textPrimary.opacity(0.016)
    /// An avatar's face: the text color at 10% over the page.
    static let avatarFace = Color(hex: 0x202122)
    /// The line a reply quote and a thread's card hang from (`--thread-spine`).
    static let spine = textPrimary.opacity(0.18)
    /// Behind a sheet.
    static let scrim = Color(red: 5 / 255, green: 6 / 255, blue: 8 / 255).opacity(0.62)

    // Radii derive from the theme's 10.
    static let radiusXS: CGFloat = 4
    static let radiusSmall: CGFloat = 6
    static let radiusMedium: CGFloat = 8
    static let radius: CGFloat = 10
    static let radiusLarge: CGFloat = 14

    /// The header every column starts with: the desktop's 48px, the same on each side so their
    /// hairlines meet.
    static let headerHeight: CGFloat = 48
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
        let size = (size * 2).rounded() / 2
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

    /// How much larger than the default the reader's text size is: Dynamic Type, as the system's
    /// body style grows from its 17 points at Large.
    static func scale(_ size: DynamicTypeSize) -> CGFloat {
        switch size {
        case .xSmall: 0.82
        case .small: 0.88
        case .medium: 0.94
        case .large: 1
        case .xLarge: 1.12
        case .xxLarge: 1.24
        case .xxxLarge: 1.35
        case .accessibility1: 1.6
        case .accessibility2: 1.9
        case .accessibility3: 2.2
        case .accessibility4: 2.5
        case .accessibility5: 2.8
        @unknown default: 1
        }
    }
}

/// The desktop's type steps (DESIGN.md, "Type"), each a point or so larger on the phone, where it
/// is read at arm's length and touched: the message body at 16 where the desktop has 15, as phone
/// chat apps set it. The steps keep the desktop's order and weights, and grow with Dynamic Type.
enum TypeStep {
    /// 12/16, uppercase: section labels only (the desktop's 11px label).
    case label
    /// 12/16: timestamps, meta, badges.
    case xs
    /// 13/18: the desktop's 13px as it is, for a dense line that must fit the text column (a
    /// thread's card).
    case compact
    /// 14/19: secondary rows, menus' meta, captions (the desktop's 13px).
    case sm
    /// 15/20: rows, buttons, inputs (the desktop's 14px).
    case md
    /// 16/22: message bodies and names (the desktop's 15px).
    case lg
    /// 19/24: panel titles.
    case xl
    /// 22/28: page titles.
    case xl2
    /// 28/34: sign-in and the channel start.
    case xl3

    var size: CGFloat {
        switch self {
        case .label: 12
        case .xs: 12
        case .compact: 13
        case .sm: 14
        case .md: 15
        case .lg: 16
        case .xl: 19
        case .xl2: 22
        case .xl3: 28
        }
    }

    var leading: CGFloat {
        switch self {
        case .label, .xs: 16
        case .compact: 18
        case .sm: 19
        case .md: 20
        case .lg: 22
        case .xl: 24
        case .xl2: 28
        case .xl3: 34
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
    /// above and below, as a CSS line box has; larger with the reader's Dynamic Type size.
    func type(_ step: TypeStep, _ weight: Inter.Weight = .regular) -> some View {
        modifier(TypeStepModifier(step: step, weight: step == .label ? .semibold : weight))
    }
}

private struct TypeStepModifier: ViewModifier {
    let step: TypeStep
    let weight: Inter.Weight
    @Environment(\.dynamicTypeSize) private var dynamicType

    func body(content: Content) -> some View {
        let scale = Inter.scale(dynamicType)
        let size = step.size * scale
        let font = Inter.uiFont(size, weight)
        let extra = max(0, step.leading * scale - font.lineHeight)
        content
            .font(Inter.font(size, weight))
            .tracking(step.tracking * size)
            .lineSpacing(extra)
            .padding(.vertical, extra / 2)
            .textCase(step == .label ? .uppercase : nil)
    }
}

/// A length that grows with the reader's text size, for rows that hold text: they keep their
/// proportions instead of clipping it.
@propertyWrapper
struct Scaled: DynamicProperty {
    @Environment(\.dynamicTypeSize) private var dynamicType
    let base: CGFloat

    init(_ base: CGFloat) { self.base = base }

    var wrappedValue: CGFloat { (base * max(1, Inter.scale(dynamicType))).rounded() }
}
