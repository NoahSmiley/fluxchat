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
    /// Your own messages (`--msg-own`, the desktop's "highlight own messages", on by default;
    /// You, Appearance turns it off).
    static var ownMessage: Color { AppearancePrefs.highlightOwnMessages ? textPrimary.opacity(0.016) : .clear }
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

    /// The header every screen starts with.
    static var headerHeight: CGFloat { Metrics.headerHeight }
}

/// The phone's sizes and density, measured in points from screenshots of Discord's iPhone app
/// (2024 to 2026, standard text size), so Flux sits in the hand as the app its people know does.
/// The colors, type and shapes stay the desktop's; only scale, density and alignment come from
/// here. Rows that hold text grow with Dynamic Type (`Scaled`); at the standard size they are these.
enum Metrics {
    // The conversation.
    /// Side padding of the list and the composer (Discord: the avatar 16 from the edge).
    static let edge: CGFloat = 16
    /// Discord: 40.
    static let messageAvatar: CGFloat = 40
    /// From the avatar's right edge to the text (Discord: 12, text at 68).
    static let avatarGap: CGFloat = 12
    /// Where message text starts: the edge, the avatar and the gap.
    static var textColumn: CGFloat { edge + messageAvatar + avatarGap }
    /// Above a message that opens a group (Discord's default group spacing, 16) and above each
    /// follow-up in it (Discord: 5 more than a line).
    static let groupTop: CGFloat = 16
    static let followTop: CGFloat = 4
    /// From the safe area to the header's hairline (Discord: 56).
    static let headerHeight: CGFloat = 56
    /// The composer, one line (Discord's 2026 composer: 54 to 58 tall, 16 in from the edges).
    static let composerLine: CGFloat = 52

    // Lists of channels.
    /// A channel's row (Discord: 36 apart).
    static let channelRow: CGFloat = 36
    static let threadRow: CGFloat = 32
    /// Home, Channels, Messages and You above the home indicator (Discord: 45, 20-point icons).
    static let tabBar: CGFloat = 46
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

/// The desktop's type steps (DESIGN.md, "Type") at the phone's sizes, measured against Discord's
/// iPhone app: its 16-point message text has a 7.7-point x-height and sets "Why does the 'Apply'
/// button in the paid" 261 points wide; Inter, wider and taller in the x, matches both at 14 (7.6
/// and 261). Each step is Discord's size by that ratio, so the steps keep the desktop's order and
/// weights, and grow with Dynamic Type from there.
enum TypeStep {
    /// 11/14, uppercase: section labels only (Discord's 12-point category labels).
    case label
    /// 11/14: timestamps, meta, badges (Discord's 12-point timestamps).
    case xs
    /// 12/16: a dense line that must fit the text column (a thread's card).
    case compact
    /// 13/18: secondary rows, menus' meta, captions.
    case sm
    /// 14/20: rows, buttons, inputs (Discord's 16-point channel rows).
    case md
    /// 14/21: message bodies and names (Discord's 16 on a 21-point line).
    case lg
    /// 16/21: the header's title (Discord's 18).
    case xl
    /// 18/24: page titles and a person's name.
    case xl2
    /// 24/30: sign-in and the channel start.
    case xl3

    var size: CGFloat {
        switch self {
        case .label: 11
        case .xs: 11
        case .compact: 12
        case .sm: 13
        case .md: 14
        case .lg: 14
        case .xl: 16
        case .xl2: 18
        case .xl3: 24
        }
    }

    var leading: CGFloat {
        switch self {
        case .label, .xs: 14
        case .compact: 16
        case .sm: 18
        case .md: 20
        case .lg: 21
        case .xl: 21
        case .xl2: 24
        case .xl3: 30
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

extension View {
    /// Text at a size of its own (a screen drawn to its own sizes, as Home is), with its line
    /// height and tracking in ems, growing with Dynamic Type as the steps do.
    func type(size: CGFloat, leading: CGFloat, _ weight: Inter.Weight = .regular, tracking: CGFloat = 0,
              uppercase: Bool = false) -> some View {
        modifier(SizedTypeModifier(size: size, leading: leading, weight: weight, tracking: tracking, uppercase: uppercase))
    }
}

private struct SizedTypeModifier: ViewModifier {
    let size: CGFloat
    let leading: CGFloat
    let weight: Inter.Weight
    let tracking: CGFloat
    let uppercase: Bool
    @Environment(\.dynamicTypeSize) private var dynamicType

    func body(content: Content) -> some View {
        let scale = Inter.scale(dynamicType)
        let font = Inter.uiFont(size * scale, weight)
        let extra = max(0, leading * scale - font.lineHeight)
        content
            .font(Inter.font(size * scale, weight))
            .tracking(tracking * size * scale)
            .lineSpacing(extra)
            .padding(.vertical, extra / 2)
            .textCase(uppercase ? .uppercase : nil)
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
