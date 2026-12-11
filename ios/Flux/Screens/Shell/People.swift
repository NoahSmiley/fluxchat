import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

extension MemberEntry {
    /// Who is on, as Home's strip and the people sheet list them: you first, then the people in a
    /// room, then online, idle and do not disturb, each by name; offline last.
    @MainActor
    static func ordered(_ chat: ChatStore) -> [MemberEntry] {
        all(chat).sorted { a, b in
            if a.isMe != b.isMe { return a.isMe }
            let (ra, rb) = (a.rank, b.rank)
            if ra != rb { return ra < rb }
            return a.member.displayName.localizedCaseInsensitiveCompare(b.member.displayName) == .orderedAscending
        }
    }

    /// In a room, online, idle, do not disturb, offline.
    private var rank: Int {
        if room != nil { return 0 }
        if !online { return 4 }
        switch status {
        case "idle": return 2
        case "dnd": return 3
        default: return 1
        }
    }

    /// What to call them here: "You", or their name on this server.
    var shownName: String { isMe ? "You" : member.displayName }

    /// The status a dot shows: none while offline (or invisible, to themselves).
    var dot: String? { online && status != "invisible" ? status : nil }
}

/// Overlapping faces, each cut out of the surface behind it, then how many more.
struct FacePile: View {
    let people: [VoiceParticipant]
    var size: CGFloat = 24
    var surface: Color = Theme.bgPrimary
    var limit = 3

    var body: some View {
        HStack(spacing: -7) {
            // Made by Face's own init, not a closure of this body: SwiftUI may make a list's items
            // on its render thread while something animates (ChannelList.swift).
            ForEach(people.prefix(limit).map { Face.Item(userId: $0.userId, size: size, surface: surface) }, content: Face.init)
            if people.count > limit {
                Text("+\(people.count - limit)")
                    .type(size: 12, leading: 16, .semibold)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textMuted)
                    .rolling(people.count - limit)
                    .padding(.leading, 11)
                    .transition(.pop)
            }
        }
        // Someone joining scales up into their place as the others slide over; someone leaving
        // sinks out of it as the others close up.
        .animation(Motion.move, value: people.map(\.userId))
        .accessibilityHidden(true)
    }

    /// One face of the pile, cut out of the surface behind it.
    private struct Face: View {
        struct Item: Identifiable {
            let userId: String
            let size: CGFloat
            let surface: Color
            var id: String { userId }
        }

        let item: Item
        @Environment(ChatStore.self) private var chat

        nonisolated init(_ item: Item) {
            self.item = item
        }

        var body: some View {
            Avatar(name: chat.displayName(of: item.userId), url: chat.image(of: item.userId), size: item.size)
                .padding(2)
                .background(Circle().fill(item.surface))
                .transition(.face)
        }
    }
}

/// The room mark: a speaker with its sound.
struct RoomGlyph: View {
    var size: CGFloat = 16

    var body: some View {
        IconView(icon: .voice, size: size)
            .foregroundStyle(Theme.textMuted)
    }
}

/// A Join button for a room, shown only once the phone can take part in calls (`VoiceSupport`).
struct JoinButton: View {
    let room: String
    /// Green on Home, as the live rows are; the accent elsewhere, as an action.
    var solid = false
    @Environment(Navigator.self) private var nav
    @Environment(Session.self) private var session

    var body: some View {
        if VoiceSupport.available {
            // Not for the room you're already in: the call bar is that room's.
            InCall(call: session.call, room: room) { button }
        }
    }

    private var button: some View {
        Button { nav.joining = room } label: {
            Text("Join")
                .type(size: solid ? 13 : 12.5, leading: 16, .semibold)
                .foregroundStyle(solid ? Color(hex: 0x04140C) : Theme.accent)
                .padding(.horizontal, solid ? 14 : 12)
                .frame(height: solid ? 32 : 30)
                .background(Capsule().fill(solid ? Theme.statusOnline : Theme.accentSoft))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("join-\(room)")
    }
}

/// What it holds, unless the phone is in this room's call, joining it or knocking on it.
private struct InCall<Content: View>: View {
    @ObservedObject var call: CallController
    let room: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        if !(call.phase != .idle && call.roomId == room) { content() }
    }
}

// MARK: - The people sheet

/// Everyone in the community, from the chat's faces: the people in each room under it, then who
/// is online, then who isn't, four to a row. A face opens that person's card.
struct PeopleSheet: View {
    @Environment(ChatStore.self) private var chat
    @State private var person: String?

    var body: some View {
        let entries = MemberEntry.ordered(chat)
        let on = entries.filter(\.online).count
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline) {
                    Text("\(on) on in \(chat.community?.name ?? "Flux")")
                        .type(size: 17, leading: 22, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                    Spacer(minLength: 8)
                    Text("Tap someone for their profile")
                        .type(size: 12.5, leading: 16)
                        .foregroundStyle(Theme.textMuted)
                }
                .padding(.horizontal, 16)
                .frame(height: 40)
                .padding(.top, 14)
                ForEach(chat.rooms.filter { !(chat.voiceStates[$0.id] ?? []).isEmpty }) { room in
                    let people = chat.voiceStates[room.id] ?? []
                    section(title: "In \(room.name)", room: room.id)
                    grid(people.compactMap { MemberEntry.of($0.userId, in: chat) }, in: people)
                }
                let around = entries.filter { $0.online && $0.room == nil }
                if !around.isEmpty {
                    section(title: "Online")
                    grid(around)
                }
                let away = entries.filter { !$0.online }
                if !away.isEmpty {
                    section(title: "Offline")
                    grid(away)
                }
            }
            .padding(.bottom, 16)
        }
        .presentationDetents([.fraction(0.72), .large])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(18)
        .presentationDragIndicator(.visible)
        .sheet(item: Binding(get: { person.map(PersonID.init) }, set: { person = $0?.id })) { person in
            ProfileSheet(userId: person.id)
        }
        .youActions()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("people-sheet")
    }

    private func section(title: String, room: String? = nil) -> some View {
        HStack(spacing: 6) {
            if room != nil { RoomGlyph(size: 13) }
            Text(title)
                .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
                .foregroundStyle(Theme.textMuted)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let room { JoinButton(room: room) }
        }
        .padding(.horizontal, 16)
        .frame(height: 36)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isHeader)
    }

    private func grid(_ entries: [MemberEntry], in room: [VoiceParticipant] = []) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 4), count: 4), spacing: 4) {
            ForEach(entries) { entry in
                Button { person = entry.id } label: {
                    PersonCell(entry: entry, participant: room.first { $0.userId == entry.id }, surface: Theme.bgTertiary)
                }
                .buttonStyle(.plain)
                .personActions(entry.id)
                .accessibilityIdentifier("people-\(entry.member.username)")
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
    }
}

/// A person in a grid: their face with its dot, their name, and their state under it: in a room,
/// muted or deafened by a moderator when they are; else their status.
struct PersonCell: View {
    let entry: MemberEntry
    var participant: VoiceParticipant?
    var surface: Color

    var body: some View {
        VStack(spacing: 5) {
            Avatar(name: entry.member.displayName, url: entry.member.image, size: 56, status: entry.dot, surface: surface)
                .opacity(entry.online ? 1 : 0.55)
            Text(entry.shownName)
                .type(size: 12.5, leading: 16, .medium)
                .foregroundStyle(entry.online ? Theme.textPrimary : Theme.textMuted)
                .lineLimit(1)
            Text(state)
                .type(size: 11, leading: 13)
                .foregroundStyle(Theme.textMuted)
                .lineLimit(1)
                .padding(.top, -3)
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(entry.shownName), \(state)")
    }

    private var state: String {
        if let participant {
            if participant.serverDeafened { return "Deafened" }
            if participant.serverMuted { return "Muted" }
        }
        return Avatar.statusLabel(entry.online ? (entry.status == "invisible" ? "online" : entry.status) : "offline")
    }
}

// MARK: - A room's sheet

/// Who is in a room, from its row on Home or in the channel menu: their faces and names, and
/// whether a moderator muted them; Join once the phone can.
struct RoomSheet: View {
    let roomId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var person: String?
    /// Another live room, picked from the list under this one's people.
    @State private var picked: String?

    var body: some View {
        let roomId = picked ?? self.roomId
        let room = chat.channel(roomId)
        let people = chat.voiceStates[roomId] ?? []
        // The other rooms people are in, busiest first: the live chip on Home shows only one.
        let others = chat.rooms
            .filter { $0.id != roomId && !(chat.voiceStates[$0.id] ?? []).isEmpty }
            .sorted { (chat.voiceStates[$0.id]?.count ?? 0) > (chat.voiceStates[$1.id]?.count ?? 0) }
        VStack(alignment: .leading, spacing: 0) {
            // Another live room picked from the list below slides up into this one's place.
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 12) {
                    RoomGlyph(size: 20)
                        .frame(width: 40, height: 40)
                        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.statusOnline.opacity(0.12)))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(room?.name ?? "Room")
                            .type(size: 17, leading: 22, .semibold)
                            .foregroundStyle(Theme.textPrimary)
                        Text(people.isEmpty ? "No one is here yet" : people.count == 1 ? "1 person is here" : "\(people.count) people are here")
                            .type(size: 13, leading: 17)
                            .foregroundStyle(Theme.textMuted)
                            .contentTransition(.numericText(value: Double(people.count)))
                            .animation(Motion.enterSmall, value: people.count)
                    }
                    Spacer(minLength: 8)
                    JoinButton(room: roomId, solid: true)
                }
                .padding(.horizontal, 16)
                .padding(.top, 20)
                .padding(.bottom, 8)
                // The streams and music of the room you're in (Screens/Room).
                RoomSheetMedia(roomId: roomId, media: session.call.media) { nav.room = nil }
                // Who is here, on the call's stage (Screens/Room/Stage.swift): in the room you're
                // in, with each one's volume and what the call knows of them.
                if !people.isEmpty {
                    RoomStage(roomId: roomId, people: people, call: session.call, media: session.call.media,
                              height: stageHeight(people.count, others: others.count), open: { person = $0 }) { id in
                        // Their stream on the stage, in the room's Voice tab, once this sheet has gone.
                        nav.room = nil
                        let media = session.call.media
                        Task {
                            try? await Task.sleep(for: .milliseconds(450))
                            media.staged = id
                            media.panel = .voice
                        }
                    }
                }
            }
            .id(roomId)
            .transition(.asymmetric(insertion: .slide(.bottom, by: Motion.Travel.pane), removal: .slide(.top, by: Motion.Travel.pane)))
            if !others.isEmpty {
                Text("Also live")
                    .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 4)
                    .accessibilityAddTraits(.isHeader)
                ForEach(others.map { AlsoLiveRow.Item(room: $0, pick: { id in withAnimation(Motion.move) { picked = id } }) },
                        content: AlsoLiveRow.init)
            }
            Spacer(minLength: 0)
        }
        // As tall as the room's stage, the other live rooms' list, and the room's streams and music.
        .modifier(RoomSheetDetents(base: Self.header + (people.isEmpty ? 16 : stageHeight(people.count, others: others.count))
                                   + (others.isEmpty ? 0 : 36 + CGFloat(others.count) * 44) + 12,
                                   roomId: roomId, media: session.call.media, music: session.call.media.music))
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(18)
        .presentationDragIndicator(.visible)
        .sheet(item: Binding(get: { person.map(PersonID.init) }, set: { person = $0?.id })) { person in
            ProfileSheet(userId: person.id)
        }
        .youActions()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("room-sheet")
    }

    /// The sheet above its people: the room's mark, name and count, and Join.
    static let header: CGFloat = 76

    /// The stage's height for `count` people: their rows at the largest faces the headcount asks
    /// for that fit what the screen leaves for them (the sheet tops out short of the screen's top).
    private func stageHeight(_ count: Int, others: Int) -> CGFloat {
        let screen = UIScreen.main.bounds.size
        let room = screen.height * 0.86 - Self.header - (others == 0 ? 0 : 36 + CGFloat(others) * 44)
            - RoomSheetMedia.extra(session.call.media, roomId: picked ?? roomId)
        let edge = StageGeometry.edge
        let fit = StageLayout.fit(count: count, width: Double(screen.width - 2 * edge), height: Double(max(0, room - 2 * edge)))
        return min(CGFloat(fit.height(count)) + 2 * edge, max(room, 120))
    }
}

/// The people in a room's sheet, on the call's stage: in the call you're in, as its Voice tab shows
/// them (a tap on a face is their volume); in another room, who the gateway says is there and
/// whether a moderator muted them, a tap on a face their card. A tap on a name opens their card, a
/// long press their menu.
private struct RoomStage: View {
    let roomId: String
    let people: [VoiceParticipant]
    @ObservedObject var call: CallController
    @ObservedObject var media: RoomMedia
    let height: CGFloat
    let open: (String) -> Void
    /// A sharer's mark: their stream on the call's stage.
    let watch: (String) -> Void
    @State private var actions = StageActions()
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let inCall = call.inCall && call.roomId == roomId
        let sharing = Set(media.sharers.map(\.id))
        let shown: [StagePerson] = inCall
            ? call.faces.map { face in
                StagePerson(id: face.id, name: face.name, image: face.image, isSelf: face.id == call.selfId, talking: face.talking,
                            muted: face.muted, deafened: face.deafened, moderated: face.moderated, connecting: face.connecting,
                            streaming: sharing.contains(face.id),
                            volume: face.id == call.selfId || face.connecting ? nil : call.volumes[face.id] ?? 1,
                            known: chat.members[face.id] != nil)
            }
            : people.map { person in
                StagePerson(id: person.userId, name: chat.displayName(of: person.userId), image: chat.image(of: person.userId),
                            isSelf: person.userId == chat.me.id, muted: person.serverMuted || person.serverDeafened,
                            deafened: person.serverDeafened, moderated: person.serverMuted || person.serverDeafened,
                            known: chat.members[person.userId] != nil)
            }
        let controller = call
        actions.setVolume = { id, volume in controller.setVolume(volume, for: id) }
        actions.profile = open
        actions.watch = watch
        return VoiceStage(people: shown, streamId: nil, actions: actions, ground: Theme.bgTertiary) { EmptyView() }
            .frame(height: height)
    }
}

/// Another room people are in, under the room's sheet: a tap shows it in the sheet.
private struct AlsoLiveRow: View {
    struct Item: Identifiable {
        let room: Channel
        let pick: @MainActor (String) -> Void
        var id: String { room.id }
    }

    let item: Item
    @Environment(ChatStore.self) private var chat

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        Button { item.pick(item.room.id) } label: {
            HStack(spacing: 10) {
                RoomGlyph(size: 16)
                Text(item.room.name)
                    .type(size: 14, leading: 18, .medium)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                FacePile(people: chat.voiceStates[item.room.id] ?? [], size: 22, surface: Theme.bgTertiary)
            }
            .padding(.horizontal, 16)
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.room.name)
        .accessibilityIdentifier("also-live-\(item.room.name)")
        .transition(.row)
    }
}

/// A sheet's item: someone, by id.
struct PersonID: Identifiable {
    let id: String
}
