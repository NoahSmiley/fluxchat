import FluxCall
import SwiftUI

/// The call you're in, as a card: the room, how long you've been in it and who is (the one
/// talking ringed green), then Mute, Deafen and Leave. Under the channel bar on Home, under the
/// header in a thread or a conversation. While a knock waits it says so, with Cancel. Nothing
/// shows outside a call, except what stopped the last join until it's dismissed.
struct CallBar: View {
    @ObservedObject var call: CallController
    @State private var details = false
    /// Where it hangs: under a bar or header (`.top`), or over something at the foot (`.bottom`),
    /// the gap on the side that faces the page.
    var edge: VerticalEdge = .top

    var body: some View {
        // The panel arrives and leaves on the desktop's handoff (Design/Glide.swift).
        VStack(spacing: 0) {
            switch call.phase {
            case .connecting, .connected:
                placed(inCall)
            case .knocking:
                placed(knocking)
            case .idle:
                if let problem = call.problem {
                    placed(notice(problem))
                } else if !call.newDeviceKeys.isEmpty {
                    // A new device key someone hasn't acknowledged outlives the call it showed up in.
                    placed(newKeys)
                }
            }
        }
        .animation(Glide.handoff, value: call.phase)
        .animation(Glide.handoff, value: call.problem)
    }

    private func placed(_ card: some View) -> some View {
        card
            .padding(.horizontal, 12)
            .padding(edge == .top ? .top : .bottom, 8)
            .transition(Glide.panel(edge == .top ? .top : .bottom))
    }

    // MARK: In a call

    private var inCall: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                // The room's name opens what the call's encryption says (the call code, who can
                // hear it), as the desktop's lock does.
                Button { details = true } label: {
                    HStack(spacing: 8) {
                        statusMark
                        Text(call.roomName)
                            .font(Inter.font(13, .semibold))
                            .foregroundStyle(Theme.textPrimary)
                            .lineLimit(1)
                        elapsed
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(call.roomName), \(statusLabel)")
                .accessibilityIdentifier("call-room")
                faces
            }
            // Its streams, music and sounds (Screens/Room).
            RoomStrip(media: call.media)
            if let line = noticeLine {
                // Down into place over the controls as something needs saying, back up as it's
                // settled.
                Text(line)
                    .font(Inter.font(12))
                    .foregroundStyle(call.encryption?.state == .failed ? Theme.danger : Theme.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("call-notice")
                    .transition(.row)
            }
            HStack(spacing: 8) {
                control(call.isMuted || call.serverMuted ? .micOff : .mic,
                        call.isMuted ? "Unmute" : "Mute", id: "call-mute", disabled: call.serverMuted || call.serverDeafened, on: call.isMuted || call.serverMuted,
                        spoken: call.serverDeafened ? "Deafened by a moderator" : call.serverMuted ? "Muted by a moderator" : nil) {
                    call.toggleMute()
                }
                control(call.isDeafened || call.serverDeafened ? .headphonesOff : .headphones,
                        call.isDeafened ? "Undeafen" : "Deafen", id: "call-deafen", disabled: call.serverDeafened, on: call.isDeafened || call.serverDeafened,
                        spoken: call.serverDeafened ? "Deafened by a moderator" : nil) {
                    call.toggleDeafen()
                }
                control(.leaveCall, "Disconnect", id: "call-leave", leave: true) {
                    call.leave()
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(CallColors.card))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLarge).strokeBorder(CallColors.cardLine, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call-bar")
        .sheet(isPresented: $details) { CallDetails(call: call) }
    }

    /// How long since the join; "Securing" until the call's keys are in. Each word rises into the
    /// place of the last.
    @ViewBuilder private var elapsed: some View {
        if call.phase == .connecting || call.encryption?.state == .securing {
            Text("Securing").font(Inter.font(12)).foregroundStyle(Theme.textMuted)
                .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        } else if call.encryption?.state == .failed {
            Text("Not encrypted").font(Inter.font(12)).foregroundStyle(Theme.danger)
                .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        } else if let since = call.joinedAt {
            TimelineView(.periodic(from: since, by: 1)) { context in
                Text(Self.clock(context.date.timeIntervalSince(since)))
                    .font(Inter.font(12))
                    .monospacedDigit()
                    .foregroundStyle(Theme.textMuted)
            }
            .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        }
    }

    /// Who is in the call; a tap opens the room's Voice tab, where everyone is on its stage.
    private var faces: some View {
        let shown = Array(call.faces.prefix(4))
        return HStack(spacing: 8) {
            // Four faces fit beside a room's name; the rest are a count. Each face is made by its
            // own init, not a closure of this body: SwiftUI may make a list's items on its render
            // thread while something animates (ChannelList.swift).
            ForEach(shown.map { CallFaceView.Item(face: $0, unheard: call.unheard.contains($0.id), isSelf: $0.id == call.selfId) },
                    content: CallFaceView.init)
            if call.faces.count > 4 {
                Text("+\(call.faces.count - 4)")
                    .font(Inter.font(12, .semibold))
                    .foregroundStyle(Theme.textSecondary)
                    .rolling(call.faces.count - 4)
                    .transition(.pop)
            }
        }
        // Someone joining scales up into their place as the others slide over for them; someone
        // leaving sinks out as the rest close up.
        .animation(Motion.move, value: shown.map(\.id))
        // 44 points tall to touch, around the 34-point faces.
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        .padding(.vertical, -5)
        .onTapGesture { call.media.panel = .voice }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Voice")
        .accessibilityHint("Shows everyone in the call")
        .accessibilityAction { call.media.panel = .voice }
        .accessibilityIdentifier("call-faces")
    }

    /// One line when something needs saying: a moderator's mute, a missing microphone, a
    /// failed group, a new device, someone who can't be heard.
    private var noticeLine: String? {
        if call.encryption?.state == .failed { return "Not encrypted, so you can't hear or be heard." }
        if call.security.hasProblem {
            return "Something about who holds this call's keys needs checking. Tap the room's name."
        }
        if call.phase == .connected, call.encryption?.canSend == false, call.encryption?.state != .failed,
           call.encryption?.epoch != nil {
            return "Securing the call: you can't be heard for a moment."
        }
        if call.serverDeafened { return "A moderator deafened you in this server." }
        if call.serverMuted { return "A moderator muted you in this server." }
        if !call.micAllowed { return "Listening only: allow the microphone in Settings to talk." }
        if let problem = call.problem { return problem }
        if let id = call.unreadableHolders.first {
            return "\(call.displayName(of: id))'s audio can't be decrypted right now."
        }
        if let unheard = call.faces.first(where: { call.unheard.contains($0.id) }) {
            return "\(unheard.name)'s audio isn't encrypted for this call, so it isn't played."
        }
        if let fresh = call.newDeviceKeys.last {
            return "\(call.displayName(of: fresh.userId)) is on a device key you haven't seen for them before. Tap the room's name."
        }
        return nil
    }

    /// `spoken`: what VoiceOver says instead of the label, as the desktop's tooltip says it
    /// ("Muted by a moderator").
    private func control(_ icon: Icon, _ label: String, id: String, disabled: Bool = false, leave: Bool = false, on: Bool = false,
                         spoken: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                // The icon turns into its other self (mic to slashed mic) and the word rolls to
                // its other one, as the button takes or loses its red.
                TurningIcon(icon: icon, size: 18)
                Text(label).font(Inter.font(12.5, .semibold))
                    .contentTransition(.numericText())
            }
            .foregroundStyle(leave || on ? Theme.danger : Theme.textSecondary)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(on ? Theme.dangerSoft : CallColors.control))
            .animation(Motion.enterSmall, value: on)
            .animation(Motion.enterSmall, value: label)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.4 : 1)
        .accessibilityLabel(spoken ?? label)
        .accessibilityIdentifier(id)
    }

    /// The desktop's lock once the call is end-to-end encrypted (voice-sidebar.css), red with a
    /// problem; until then the dot says how far it has got.
    @ViewBuilder
    private var statusMark: some View {
        // The dot turns into the lock as the call's keys come in.
        if call.encryption?.state == .encrypted {
            IconView(icon: .lock, size: 11).foregroundStyle(call.security.hasProblem ? Theme.danger : Theme.textMuted)
                .transition(.turn)
        } else {
            Circle().fill(statusColor).frame(width: 8, height: 8)
                .animation(Motion.enterSmall, value: statusColor)
                .transition(.turn)
        }
    }

    private var statusColor: Color {
        if call.security.hasProblem { return Theme.danger }
        return switch call.encryption?.state {
        case .encrypted: Theme.statusOnline
        case .failed: Theme.danger
        default: Theme.statusIdle
        }
    }

    private var statusLabel: String {
        if call.security.hasProblem { return "End-to-end encrypted, with a problem" }
        return switch call.encryption?.state {
        case .encrypted: "End-to-end encrypted"
        case .failed: "Not encrypted"
        default: "Securing the call"
        }
    }

    static func clock(_ seconds: TimeInterval) -> String {
        let total = max(0, Int(seconds))
        let (hours, minutes, secs) = (total / 3600, total / 60 % 60, total % 60)
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, secs) : String(format: "%d:%02d", minutes, secs)
    }

    // MARK: Knocking and problems

    private var knocking: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Knocked on \(call.roomName)")
                    .font(Inter.font(14, .semibold))
                    .foregroundStyle(Theme.textPrimary)
                Text("You'll join once someone inside lets you in.")
                    .font(Inter.font(12))
                    .foregroundStyle(Theme.textMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button("Cancel") { call.cancelKnock() }
                .font(Inter.font(13, .semibold))
                .foregroundStyle(Theme.textSecondary)
                .accessibilityIdentifier("call-cancel-knock")
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLarge).strokeBorder(Theme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call-knocking")
    }

    /// Device keys seen for the first time that nobody has acknowledged, after the call.
    private var newKeys: some View {
        let names = call.newDeviceKeys.map { call.displayName(of: $0.userId) }
        return HStack(spacing: 12) {
            Text("\(names.joined(separator: " and ")) \(names.count == 1 ? "was" : "were") on a device key you hadn't seen for them before. If you didn't expect that, ask them.")
                .font(Inter.font(13))
                .foregroundStyle(Theme.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            Button("Got it") { call.dismissNewDeviceKeys() }
                .font(Inter.font(13, .semibold))
                .foregroundStyle(Theme.accent)
                .accessibilityIdentifier("call-keys-seen")
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Theme.bgTertiary))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call-new-keys")
    }

    private func notice(_ problem: String) -> some View {
        HStack(spacing: 8) {
            Text(problem)
                .font(Inter.font(13))
                .foregroundStyle(Theme.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                call.problem = nil
            } label: {
                IconView(icon: .close, size: 14).foregroundStyle(Theme.textMuted).frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Theme.bgTertiary))
        .accessibilityIdentifier("call-problem")
    }
}

/// One face in the call: their picture or initials, ringed while they talk, with a slashed
/// microphone (or headphones) at the corner when they're muted (or deafened): gray for others, as
/// the stage's and the desktop's room card's, and red for your own.
private struct CallFaceView: View {
    struct Item: Identifiable {
        let face: CallFace
        let unheard: Bool
        let isSelf: Bool
        var id: String { face.id }
    }

    let face: CallFace
    let unheard: Bool
    let isSelf: Bool

    /// Made off the main actor when SwiftUI makes the faces' items there (CallBar.faces).
    nonisolated init(_ item: Item) {
        face = item.face
        unheard = item.unheard
        isSelf = item.isSelf
    }

    var body: some View {
        Avatar(name: face.name, url: face.image, size: 34, surface: CallColors.card)
            .opacity(unheard ? 0.5 : 1)
            .overlay {
                // On the moment they speak and off the moment they stop: never animated
                // (docs/DESIGN.md, Motion).
                if face.talking {
                    Circle().strokeBorder(Theme.accent, lineWidth: 2).padding(-4)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                // Muted or deafened, the slashed mark pops onto the corner.
                if face.deafened || face.muted {
                    IconView(icon: face.deafened ? .headphonesOff : .micOff, size: 10)
                        .foregroundStyle(isSelf ? Theme.danger : Theme.textMuted)
                        .padding(2)
                        .background(Circle().fill(CallColors.card))
                        .offset(x: 4, y: 4)
                        .transition(.pop)
                }
            }
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityIdentifier("call-face-\(face.id)")
            .transition(.face)
    }

    private var label: String {
        var parts = [face.name]
        if face.talking { parts.append("talking") }
        if face.deafened { parts.append("deafened") } else if face.muted { parts.append("muted") }
        if unheard { parts.append("can't be heard") }
        return parts.joined(separator: ", ")
    }
}

/// The call card's own greens (the reference's K2 card), from the presence green over the page.
enum CallColors {
    static let card = Theme.bgSecondary
    static let cardLine = Theme.border
    static let control = Theme.modifierHover
    /// Text on the red Leave button.
    static let onLeave = Color(hex: 0x1D0A0B)
}
