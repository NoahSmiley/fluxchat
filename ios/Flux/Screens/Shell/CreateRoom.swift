import FluxChat
import FluxProtocol
import SwiftUI

/// Opening a room from the phone, as the desktop's createRoom (JoinVoiceHelpers.tsx): the next
/// free "Room n", listed at once, then its call joined the way Join joins one (`Navigator.joining`),
/// the call bar showing. What the server refuses is said in the call bar's line.
@MainActor
enum RoomOpening {
    /// One at a time, as the desktop's `opening`.
    private static var opening = false

    static func open(chat: ChatStore, session: Session, nav: Navigator) {
        guard !opening else { return }
        opening = true
        let call = session.call
        Task {
            defer { opening = false }
            do {
                let room = try await Management(chat: chat, service: session.api).openRoom(connectedRoom: call.connectedRoom)
                nav.joining = room.id
            } catch {
                call.problem = (error as? ManagementError)?.message ?? "Couldn't open a room."
            }
        }
    }
}

extension CallController {
    /// The room the phone's call is in (or going into), which the room rules count you in.
    var connectedRoom: String? { inCall ? roomId : nil }
}

/// "Create room" with its plus, at the foot of the rooms in the channel bar's menu. It goes while
/// the room rules say no (someone is alone in a room: you, or someone you could join), and comes
/// back when a room may open, as the desktop's row does.
struct CreateRoomRow: View {
    enum Look {
        /// The Channels tab's list.
        case list
        /// The chat header's channel menu.
        case menu
        /// Home, in place of Live now.
        case home
    }

    let look: Look
    /// What the row does first (the menu closes).
    var leaving: () -> Void = {}
    @Environment(Session.self) private var session

    var body: some View {
        if VoiceSupport.available {
            Rule(call: session.call, look: look, leaving: leaving)
        }
    }

    /// Watches the call, whose room counts in the rules.
    private struct Rule: View {
        @ObservedObject var call: CallController
        let look: Look
        let leaving: () -> Void
        @Environment(ChatStore.self) private var chat
        @Environment(Session.self) private var session
        @Environment(Navigator.self) private var nav
        @Environment(\.dynamicTypeSize) private var dynamicType

        var body: some View {
            let open = chat.openRoomBlock(connectedRoom: call.connectedRoom) == nil
            VStack(spacing: 0) {
                if open {
                    Button {
                        leaving()
                        RoomOpening.open(chat: chat, session: session, nav: nav)
                    } label: { row }
                    .buttonStyle(.plain)
                    .accessibilityLabel(look == .home ? "Start a room" : "Create room")
                    .accessibilityHint("Opens a room and joins its call")
                    .accessibilityIdentifier(identifier)
                }
            }
            // No fade: the row comes and goes with the rooms changing beside it, and an animation
            // here had SwiftUI's display-link thread lay the menu out while the rooms' list was
            // changing, calling ChannelList's ForEach off the main actor (a crash in Swift 6).
        }

        private var identifier: String {
            switch look {
            case .list: "create-room"
            case .menu: "menu-create-room"
            case .home: "home-start-room"
            }
        }

        @ViewBuilder
        private var row: some View {
            switch look {
            case .home:
                HStack(spacing: 4) {
                    IconView(icon: .plus, size: 14)
                    Text("Start a room").type(size: 13.5, leading: 17, .medium)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            case .list, .menu:
                HStack(spacing: 0) {
                    IconView(icon: .plus, size: 16)
                        .frame(width: 22, alignment: .leading)
                    Text("Create room").type(size: 14, leading: 18, .medium)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.textSecondary)
                .padding(.horizontal, look == .menu ? 10 : 8)
                .frame(height: ((look == .menu ? 40 : Metrics.channelRow - 2) * max(1, Inter.scale(dynamicType))).rounded())
                .contentShape(Rectangle())
                .padding(.horizontal, look == .menu ? 6 : 8)
                .padding(.bottom, look == .menu ? 0 : 2)
            }
        }
    }
}
