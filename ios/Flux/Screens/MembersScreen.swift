import FluxChat
import FluxProtocol
import SwiftUI

/// The community's members, online first, each with their presence; owners and admins say so.
struct MembersScreen: View {
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let members = chat.members.values.sorted { $0.username.localizedCaseInsensitiveCompare($1.username) == .orderedAscending }
        let online = members.filter { Self.isOnline(chat.presence[$0.userId]) }
        let offline = members.filter { !Self.isOnline(chat.presence[$0.userId]) }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                section("Online", online)
                section("Offline", offline)
            }
            .padding(.bottom, 16)
        }
        .background(Theme.bgPrimary)
        .navigationTitle("Members")
        .navigationBarTitleDisplayMode(.inline)
    }

    static func isOnline(_ status: String?) -> Bool {
        ["online", "idle", "dnd"].contains(status ?? "")
    }

    @ViewBuilder
    private func section(_ title: String, _ members: [Member]) -> some View {
        if !members.isEmpty {
            Text("\(title) — \(members.count)")
                .type(.label)
                .monospacedDigit()
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, 16)
                .padding(.top, 20)
                .padding(.bottom, 4)
                .accessibilityAddTraits(.isHeader)
            ForEach(members) { member in
                HStack(spacing: 12) {
                    Avatar(name: member.username, url: member.image, size: 32, status: chat.presence[member.userId])
                    Text(member.username)
                        .type(.lg)
                        .foregroundStyle(Self.isOnline(chat.presence[member.userId]) ? Theme.textPrimary : Theme.textSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if member.role != "member" {
                        Text(member.role == "owner" ? "Owner" : "Admin")
                            .type(.xs)
                            .foregroundStyle(Theme.textMuted)
                    }
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 48)
                .accessibilityElement(children: .combine)
            }
        }
    }
}
