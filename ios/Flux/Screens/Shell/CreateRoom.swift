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
    /// What the row does first (the menu closes).
    var leaving: () -> Void = {}
    @Environment(Session.self) private var session

    var body: some View {
        if VoiceSupport.available {
            Rule(call: session.call, leaving: leaving)
        }
    }

    /// Watches the call, whose room counts in the rules.
    private struct Rule: View {
        @ObservedObject var call: CallController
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
                    .accessibilityLabel("Create room")
                    .accessibilityHint("Opens a room and joins its call")
                    .accessibilityIdentifier("menu-create-room")
                }
            }
            // No fade: the row comes and goes with the rooms changing beside it, and an animation
            // here had SwiftUI's display-link thread lay the menu out while the rooms' list was
            // changing, calling ChannelList's ForEach off the main actor (a crash in Swift 6).
        }

        /// As a channel's row in the menu: the plus where a room's mark is, then the words.
        private var row: some View {
            HStack(spacing: 0) {
                IconView(icon: .plus, size: 16)
                    .frame(width: 22, alignment: .leading)
                Text("Create room").type(size: 14, leading: 18, .medium)
                Spacer(minLength: 0)
            }
            .foregroundStyle(Theme.textSecondary)
            .padding(.horizontal, 10)
            .frame(height: (40 * max(1, Inter.scale(dynamicType))).rounded())
            .contentShape(Rectangle())
            .padding(.horizontal, 6)
        }
    }
}
