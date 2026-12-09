import FluxCall
import SwiftUI

/// What the call's encryption needs the people in it to know, as the desktop's call panel says it
/// (src/components/voice/CallSecurity.tsx): whether it's encrypted, anyone holding the call's keys
/// who isn't shown in it (the server added a listener), the call code to compare, and who can hear
/// the call with their device keys. Opened from the call bar's room name.
struct CallDetails: View {
    @ObservedObject var call: CallController
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let status = call.encryption ?? .securing
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                    IconView(icon: status.state == .failed ? .alert : .lock, size: 16)
                        .foregroundStyle(headlineColor)
                    Text(headline)
                        .font(Inter.font(17, .semibold))
                        .foregroundStyle(Theme.textPrimary)
                    Spacer(minLength: 8)
                    Button("Done") { dismiss() }
                        .font(Inter.font(15, .semibold))
                        .foregroundStyle(Theme.textSecondary)
                        .accessibilityIdentifier("call-details-done")
                }
                Text(explanation)
                    .font(Inter.font(14))
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                ForEach(alerts, id: \.self) { alert in
                    Text(alert)
                        .font(Inter.font(14, .semibold))
                        .foregroundStyle(Theme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("call-alert")
                }
                if call.security.hasProblem {
                    // The warnings stay until seen; one whose cause is still there stays after.
                    Button("Got it") { call.acknowledgeSecurity() }
                        .font(Inter.font(14, .semibold))
                        .accessibilityIdentifier("call-security-seen")
                }
                if let code = status.callCode {
                    section("Call code") {
                        let groups = code.split(separator: " ").map(String.init)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(groups.prefix(3).joined(separator: " "))
                            Text(groups.dropFirst(3).joined(separator: " "))
                        }
                        .font(.system(size: 24, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Theme.textPrimary)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(code)
                        .accessibilityIdentifier("call-code")
                        note("Everyone in the call sees the same code. If someone reads you a different one, somebody is between you. It changes when people join or leave.")
                    }
                }
                if !status.roster.isEmpty {
                    section("Who can hear this call") {
                        // By leaf: one person can hold the keys twice, and both must show.
                        ForEach(Array(roster(status).enumerated()), id: \.offset) { _, member in
                            HStack(alignment: .firstTextBaseline) {
                                Text(call.displayName(of: member.userId) + (member.userId == call.selfId ? " (you)" : ""))
                                    .font(Inter.font(14, .semibold))
                                    .foregroundStyle(flagged(member) ? Theme.danger : Theme.textPrimary)
                                Spacer(minLength: 8)
                                Text(Self.grouped(member.fingerprint))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Theme.textMuted)
                                    .multilineTextAlignment(.trailing)
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("call-holder-\(member.userId)")
                        }
                    }
                }
                if !call.newDeviceKeys.isEmpty {
                    ForEach(call.newDeviceKeys, id: \.userId) { key in
                        note("\(call.displayName(of: key.userId)) is on a device key you haven't seen for them before: a new device or a reinstall. If you didn't expect that, compare call codes.")
                    }
                    Button("Got it") { call.dismissNewDeviceKeys() }
                        .font(Inter.font(14, .semibold))
                        .foregroundStyle(Theme.accent)
                }
            }
            .padding(20)
        }
        .background(Theme.bgSecondary)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgSecondary)
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("call-details")
    }

    private var problem: Bool { call.security.hasProblem || !call.unreadableHolders.isEmpty }

    /// A leaf the warnings are about.
    private func flagged(_ member: CallRosterEntry) -> Bool {
        let found = call.security
        return found.hidden.contains(member.userId) || found.duplicated.contains(member.userId)
            || (member.userId == call.selfId && found.otherOwnDevices.contains(member.fingerprint))
    }

    private var headline: String {
        switch call.encryption?.state {
        case .failed: "Not encrypted"
        case .encrypted: problem ? "End-to-end encrypted, with a problem" : "End-to-end encrypted"
        default: "Securing the call"
        }
    }

    private var headlineColor: Color {
        switch call.encryption?.state {
        case .failed: Theme.danger
        case .encrypted: problem ? Theme.danger : Theme.statusOnline
        default: Theme.statusIdle
        }
    }

    private var explanation: String {
        switch call.encryption?.state {
        case .failed: "The keys for this call couldn't be set up, so you can't hear anyone and nobody can hear you. Leave the call and join again."
        case .encrypted: "Only the people below hold this call's keys. The server passes the audio along but can't hear it."
        default: "Setting up this call's keys. You'll hear and be heard in a moment."
        }
    }

    private var alerts: [String] {
        var out: [String] = []
        let former = call.formerlyHidden
        let hidden = call.hiddenHolders.filter { !former.contains($0) }
        if !hidden.isEmpty {
            out.append("\(names(hidden)) \(hidden.count == 1 ? "holds" : "hold") this call's keys but \(hidden.count == 1 ? "isn't" : "aren't") shown in the call. Someone may be listening in.")
        }
        if !former.isEmpty {
            out.append("\(names(former)) held this call's keys without being shown in the call. Someone may have been listening in.")
        }
        let duplicated = call.security.duplicated
        if !duplicated.isEmpty {
            out.append("\(names(duplicated)) \(duplicated.count == 1 ? "holds" : "hold") this call's keys on two devices at once. If that isn't them, someone may be listening in.")
        }
        let own = call.security.otherOwnDevices
        if !own.isEmpty {
            out.append("Another device of yours holds this call's keys (\(own.map(Self.grouped).joined(separator: ", "))). If it isn't yours, someone may be listening in.")
        }
        if !call.unreadableHolders.isEmpty {
            out.append("\(names(call.unreadableHolders)): audio can't be decrypted right now.")
        }
        return out
    }

    private func names(_ ids: [String]) -> String {
        let list = ids.map { call.displayName(of: $0) }
        guard list.count > 2 else { return list.joined(separator: " and ") }
        return list.dropLast().joined(separator: ", ") + " and " + list.last!
    }

    /// You first, then by name.
    private func roster(_ status: CallE2EE.Status) -> [CallRosterEntry] {
        status.roster.sorted { a, b in
            if a.userId == call.selfId { return true }
            if b.userId == call.selfId { return false }
            return call.displayName(of: a.userId) < call.displayName(of: b.userId)
        }
    }

    private func section(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased())
                .font(Inter.font(11, .semibold))
                .tracking(0.6)
                .foregroundStyle(Theme.textMuted)
            content()
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(Inter.font(13))
            .foregroundStyle(Theme.textMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// "a1b2c3d4…" in groups of four, as the desktop shows a device key.
    static func grouped(_ fingerprint: String) -> String {
        var groups: [String] = []
        var rest = Substring(fingerprint)
        while !rest.isEmpty {
            groups.append(String(rest.prefix(4)))
            rest = rest.dropFirst(4)
        }
        return groups.joined(separator: " ")
    }
}
