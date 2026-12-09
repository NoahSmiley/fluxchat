import FluxChat
import FluxProtocol
import SwiftUI

/// Everyone on the server, as the desktop's Members page lists them: by role, then by the name
/// the server shows (a nickname, with the username after it), found by name as it is typed. A tap
/// opens their card with what you may do; a long press shows it as a menu; swiping offers the
/// nickname and removal where the server allows them.
struct MembersScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(YouActions.self) private var actions
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var opened: String?

    var body: some View {
        let all = MemberRules.sorted(Array(chat.members.values))
        let shown = MemberRules.matching(all, query)
        VStack(spacing: 0) {
            FormHeader(title: "Members", back: { dismiss() })
            SearchField(prompt: "Find someone", query: $query, id: "member-search")
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            List {
                Section {
                    ForEach(shown) { member in row(member) }
                } header: {
                    Text("\(all.count) \(all.count == 1 ? "member" : "members")")
                        .type(.label)
                        .foregroundStyle(Theme.textMuted)
                        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 6, trailing: 16))
                }
                Text("The owner can demote any admin and remove anyone. Admins can promote and remove members, and can demote an admin within 72 hours of that admin's promotion. Everyone sets their own nickname; admins can set those of the people they can remove.")
                    .type(.sm)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.vertical, 10)
                    .listRowBackground(Theme.bgPrimary)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.immediately)
            .overlay {
                if shown.isEmpty { Text("Nobody is called that.").type(.md).foregroundStyle(Theme.textMuted) }
            }
        }
        .background(Theme.bgPrimary)
        .toolbar(.hidden, for: .navigationBar)
        .sheet(item: Binding(get: { opened.map(PersonID.init) }, set: { opened = $0?.id })) { person in
            ProfileSheet(userId: person.id)
        }
    }

    private func row(_ member: Member) -> some View {
        let me = member.userId == chat.me.id
        let allowed = MemberRules.actions(on: member, myRole: chat.myRole, myId: chat.me.id)
        let entry = MemberEntry.of(member.userId, in: chat)
        return Button { opened = member.userId } label: {
            HStack(spacing: 12) {
                Avatar(name: member.displayName, url: member.image, size: 36, status: entry?.dot)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(member.displayName).type(.md, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                        if me { Text("(you)").type(.sm).foregroundStyle(Theme.textMuted) }
                    }
                    if member.nickname != nil {
                        Text(member.username).type(.sm).foregroundStyle(Theme.textMuted).lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                Text(MemberRules.roleLabel(member.role)).type(.sm).foregroundStyle(member.role == "member" ? Theme.textMuted : Theme.textSecondary)
            }
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(Theme.bgPrimary)
        .listRowSeparatorTint(Theme.border)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .personActions(member.userId)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if allowed.remove {
                Button { actions.question = .remove(member.userId) } label: { Text("Remove") }
                    .tint(Theme.danger)
            }
            if allowed.nickname {
                Button { actions.sheet = .nickname(member.userId) } label: { Text("Nickname") }
                    .tint(Theme.bgHover)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([member.displayName, me ? "you" : nil, member.nickname != nil ? member.username : nil,
                             MemberRules.roleLabel(member.role)].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("member-\(member.username)")
    }
}
