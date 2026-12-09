import FluxChat
import FluxDM
import FluxProtocol
import SwiftUI

/// What the phone keeps of appearance, on this phone only (as the desktop keeps it on each computer).
enum AppearancePrefs {
    static let highlightKey = "FluxHighlightOwnMessages"

    /// A faint background on the messages you sent, on unless turned off.
    static var highlightOwnMessages: Bool {
        UserDefaults.standard.object(forKey: highlightKey) as? Bool ?? true
    }
}

/// Appearance, as much of the desktop's as means something on a phone: its theme, and whether your
/// own messages are marked. Text size is the phone's own (Settings, Display and Text Size), which
/// Flux follows.
struct AppearanceScreen: View {
    @AppStorage(AppearancePrefs.highlightKey) private var highlight = true

    var body: some View {
        FormPage("Appearance") {
            FormSection("Theme", footer: "Themes you make in Flux on a computer stay on that computer.") {
                ChoiceRow(label: "Liminal", detail: "Graphite with cyan.", chosen: true,
                          leading: AnyView(swatch), id: "theme-liminal") {}
            }
            FormSection("Messages") {
                FormToggle(label: "Highlight your messages", detail: "A faint background on messages you sent.",
                           isOn: $highlight, id: "highlight-own")
            }
        }
    }

    /// The theme's ground with its accent in the corner, as the desktop's swatch.
    private var swatch: some View {
        RoundedRectangle(cornerRadius: Theme.radiusSmall)
            .fill(Theme.bgPrimary)
            .frame(width: 28, height: 28)
            .overlay(alignment: .bottomTrailing) { Circle().fill(Theme.accent).frame(width: 10, height: 10).padding(4) }
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .accessibilityHidden(true)
    }
}

/// Privacy: your direct messages are end-to-end encrypted, and their keys are on your computers,
/// not here. The computers that can read them are listed by when they were last used; their names
/// are sealed in your key backup, which only your computers open, and removing one (which
/// re-seals the keys) happens on a computer.
struct PrivacyScreen: View {
    @Environment(Session.self) private var session
    @State private var devices: [DeviceSeen]?
    /// Once this phone holds the keys, the computers as the key backup names them.
    @State private var named: [AccountDevice] = []
    @State private var failed = false

    private var keysFooter: String {
        // The desktop's Privacy words: "This computer can't read your messages yet. Enter your
        // Athion password to unlock them."
        switch session.keys.mode {
        case .locked: "This phone can't read your messages yet. Enter your Athion password to unlock them."
        default: "Only your computers hold the keys to your direct messages."
        }
    }

    var body: some View {
        FormPage("Privacy") {
            FormSection("Direct messages", footer: keysFooter) {
                FormRow(icon: .lock, "End-to-end encrypted", detail: "Nobody else can read them, the server included.")
            }
            FormSection("Computers",
                        footer: "Their names are sealed in your key backup. To remove one, or change your password, use Flux on a computer: Settings, Privacy.") {
                if !named.isEmpty {
                    ForEach(Array(named.enumerated()), id: \.element.id) { index, device in
                        if index > 0 { RowDivider(inset: 44) }
                        // As the desktop lists them: the name, its platform, and "Can read your messages"
                        // for this one, else when it was last used.
                        FormRow(icon: .file, device.current ? "\(device.device.name), this phone" : device.device.name,
                                detail: "\(device.device.platform) \u{00B7} " + (device.current ? "Can read your messages"
                                    : device.lastSeen.map { Self.seen(DeviceSeen(id: device.id, createdAt: "", lastSeen: $0)) } ?? "Not seen yet"))
                    }
                } else if let devices {
                    if devices.isEmpty {
                        FormRow(icon: nil, "None yet", detail: "A computer can read them once you sign in on it with your password.")
                    }
                    ForEach(Array(devices.enumerated()), id: \.element.id) { index, device in
                        if index > 0 { RowDivider(inset: 44) }
                        FormRow(icon: .file, devices.count == 1 ? "Your computer" : "Computer \(index + 1)", detail: Self.seen(device))
                    }
                } else if failed {
                    Button { Task { await load() } } label: {
                        FormRow(icon: .alert, "Couldn't load your computers", detail: "Tap to try again.", tone: Theme.danger)
                    }
                    .buttonStyle(RowButtonStyle())
                } else {
                    FormRow(icon: nil, "Loading") { DelayedSpinner() }
                }
            }
        }
        .task { await load() }
    }

    private func load() async {
        failed = false
        if session.keys.mode == .ready { named = await session.keys.devices() }
        do {
            devices = try await session.api.dmDevices()
        } catch {
            failed = devices == nil
        }
    }

    /// "Last seen today at 3:40 PM", "Last seen December 3", as the desktop's Privacy page says it.
    static func seen(_ device: DeviceSeen) -> String {
        guard let when = Timestamp.parse(device.lastSeen) else { return "Not seen yet" }
        if Calendar.current.isDateInToday(when) { return "Last seen today at \(when.formatted(date: .omitted, time: .shortened))" }
        return "Last seen \(when.formatted(.dateTime.month(.wide).day()))"
    }
}

/// About: this app's version and build, and the server it talks to.
struct AboutScreen: View {
    @Environment(Session.self) private var session

    var body: some View {
        let info = Bundle.main.infoDictionary
        FormPage("About") {
            VStack(spacing: 10) {
                FluxMark(size: 56)
                Text("Flux for iPhone").type(.xl, .semibold).foregroundStyle(Theme.textPrimary)
                Text("Your community's channels, rooms and people, from Athion.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 24)
            .padding(.top, 28)
            FormSection {
                FormRow(icon: nil, "Version") { RowValue(info?["CFBundleShortVersionString"] as? String ?? "?").monospacedDigit() }
                RowDivider()
                FormRow(icon: nil, "Build") { RowValue(info?["CFBundleVersion"] as? String ?? "?").monospacedDigit() }
                RowDivider()
                FormRow(icon: nil, "Server") { RowValue(session.api.baseURL.host() ?? session.api.baseURL.absoluteString) }
            }
            .accessibilityIdentifier("about-rows")
            Text("Set in Inter, with Lucide's icons.")
                .type(.sm)
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, 16)
                .padding(.top, 6)
            // Their licences, as each asks to be credited (the files ship in the app).
            FormSection("Licences") {
                ForEach(["Lucide-LICENSE", "Inter-LICENSE"], id: \.self) { name in
                    if let url = Bundle.main.url(forResource: name, withExtension: "txt"),
                       let text = try? String(contentsOf: url, encoding: .utf8) {
                        DisclosureGroup {
                            Text(text)
                                .type(.xs)
                                .foregroundStyle(Theme.textSecondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 6)
                        } label: {
                            Text(name == "Lucide-LICENSE" ? "Lucide (ISC)" : "Inter (SIL Open Font License)")
                                .type(.md, .medium)
                                .foregroundStyle(Theme.textPrimary)
                        }
                        .tint(Theme.textMuted)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .accessibilityIdentifier("licence-\(name)")
                    }
                }
            }
        }
    }
}
