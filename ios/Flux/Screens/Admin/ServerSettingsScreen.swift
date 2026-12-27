import FluxChat
import FluxProtocol
import SwiftUI

/// The server's settings, as the desktop's server pages have them (Overview, Members, Emojis,
/// Stickers, Audit log), for everyone, each part's changes for those the server lets make them:
/// its name (the owner), cleaning up old threads (admins), its channels (admins), its members,
/// emoji and stickers, the audit log (admins), and leaving it (anyone but the owner).
struct ServerSettingsScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var renaming = false
    @State private var leaving = false
    @State private var problem: String?

    var body: some View {
        let powers = chat.powers
        FormPage(chat.community?.name ?? "Server") {
            if let community = chat.community {
                FormSection("Server") {
                    if powers.renameServer {
                        Button { renaming = true } label: {
                            FormRow(icon: nil, "Name") { RowChevron(value: community.name) }
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("server-name")
                    } else {
                        FormRow(icon: nil, "Name") { RowValue(community.name) }
                    }
                    RowDivider()
                    FormRow(icon: nil, "Owner") {
                        RowValue(community.ownerId == chat.me.id ? "\(chat.displayName(of: community.ownerId)) (you)" : chat.displayName(of: community.ownerId))
                    }
                    if let created = FormDates.day(community.createdAt) {
                        RowDivider()
                        FormRow(icon: nil, "Created") { RowValue(created) }
                    }
                }

                FormSection("Manage") {
                    if powers.channels {
                        FormLink(icon: .hash, label: "Channels", value: "\(chat.channelRows.count)", id: "manage-channels") { ChannelsAdminScreen() }
                        RowDivider(inset: 44)
                    }
                    FormLink(icon: .members, label: "Members", value: "\(chat.members.count)", id: "manage-members") { MembersScreen() }
                    RowDivider(inset: 44)
                    FormLink(icon: .smile, label: "Emojis", value: "\(chat.customEmojis.count)", id: "manage-emoji") { EmojiScreen() }
                    RowDivider(inset: 44)
                    FormLink(icon: .photo, label: "Stickers", value: "\(chat.stickers.count)", id: "manage-stickers") { StickersScreen() }
                    if powers.auditLog {
                        RowDivider(inset: 44)
                        FormLink(icon: .fileText, label: "Audit log", detail: "Who did what, and when", id: "audit-log") { AuditLogScreen() }
                    }
                }

                FormSection("Threads",
                            footer: "Quiet threads move to Archived after a day, three days or a week, by how busy they were, and stop being followed. Threads nobody wrote in are deleted after a day.") {
                    FormToggle(label: "Clean up old threads automatically",
                               isOn: Binding(get: { community.threadCleanup ?? true }, set: { on in
                                   problem = nil
                                   Task {
                                       do { try await manage.setThreadCleanup(on) } catch { problem = (error as? ManagementError)?.message }
                                   }
                               }), id: "thread-cleanup")
                        .disabled(!powers.threadCleanup)
                }
                FormError(message: problem)

                if powers.leave {
                    FormSection("Membership", footer: "You can only come back with a new invite, as a new account.") {
                        Button { leaving = true } label: { FormRow(icon: .signOut, "Leave server", tone: Theme.danger) }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("leave-server")
                    }
                }
            }
        }
        .sheet(isPresented: $renaming) { RenameServerSheet() }
        .alert("Leave \(chat.community?.name ?? "the server")", isPresented: $leaving) {
            Button("Cancel", role: .cancel) {}
            Button("Leave server", role: .destructive) {
                Task {
                    do {
                        try await manage.leaveServer()
                        await chat.load()
                    } catch {
                        problem = (error as? ManagementError)?.message
                    }
                }
            }
        } message: {
            Text("You can only come back with a new invite, as a new account.")
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }
}

/// Renames the server (its owner, as the desktop offers it).
struct RenameServerSheet: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var problem: String?
    @State private var saving = false
    @FocusState private var focused: Bool

    var body: some View {
        SheetPage(title: "Server name") {
            VStack(alignment: .leading, spacing: 6) {
                Text("Name").type(.label).foregroundStyle(Theme.textMuted)
                FormField(placeholder: "Server name", text: $name, invalid: problem != nil, id: "server-name-field", focus: $focused)
                    .onSubmit(save)
                Text("Everyone sees it at once.").type(.xs).foregroundStyle(Theme.textMuted)
            }
            .padding(16)
            FormError(message: problem)
            Button(saving ? "Saving" : "Save", action: save)
                .buttonStyle(FluxButtonStyle(variant: .primary, height: 40))
                .disabled(saving || name.trimmingCharacters(in: .whitespaces).isEmpty || name == chat.community?.name)
                .padding(16)
                .accessibilityIdentifier("server-name-save")
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            name = chat.community?.name ?? ""
            focused = true
        }
    }

    private func save() {
        saving = true
        problem = nil
        Task {
            defer { saving = false }
            do {
                try await Management(chat: chat, service: session.api).renameServer(name)
                dismiss()
            } catch {
                problem = (error as? ManagementError)?.message
            }
        }
    }
}

/// Channels, for admins: the sidebar's list, a tap opening a channel's settings; Edit shows the
/// handles to drag them into a new order (a channel goes under the category above where it is
/// dropped); + makes a channel or a category. Rooms you may manage are under them.
struct ChannelsAdminScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions
    @Environment(\.dismiss) private var dismiss
    @State private var editMode = EditMode.inactive

    var body: some View {
        let rows = chat.channelRows
        let rooms = chat.visibleRooms(connectedRoom: nil).filter { chat.powers.manages(room: $0, myId: chat.me.id) }
        VStack(spacing: 0) {
            FormHeader(title: "Channels", back: { dismiss() }) {
                if chat.powers.channels {
                    Menu {
                        Button { actions.sheet = .create(parent: nil, type: .text) } label: {
                            Label { Text("Create channel") } icon: { Image(Icon.hash.rawValue) }
                        }
                        .accessibilityIdentifier("create-channel")
                        Button { actions.sheet = .create(parent: nil, type: .category) } label: {
                            Label { Text("Create category") } icon: { Image(Icon.folder.rawValue) }
                        }
                        .accessibilityIdentifier("create-category")
                    } label: {
                        IconView(icon: .plus, size: 20).frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .foregroundStyle(Theme.textSecondary)
                    .accessibilityLabel("Create")
                    .accessibilityIdentifier("create-menu")
                    Button(editMode.isEditing ? "Done" : "Edit") {
                        withAnimation { editMode = editMode.isEditing ? .inactive : .active }
                    }
                    .font(Inter.font(14, editMode.isEditing ? .semibold : .medium))
                    .foregroundStyle(editMode.isEditing ? Theme.accent : Theme.textSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityLabel(editMode.isEditing ? "Done reordering" : "Reorder channels")
                    .accessibilityIdentifier("edit-order")
                }
            }
            List {
                Section {
                    ForEach(rows) { row in
                        channelRow(row)
                    }
                    .onMove { from, to in
                        guard let source = from.first else { return }
                        let items = ChannelReorder.move(chat.channels, from: source, to: to)
                        actions.run { try await Management(chat: chat, service: session.api).reorder(items) }
                    }
                    if editMode.isEditing {
                        Text("A channel goes under the category above where you drop it. To put a category in another, open its settings.")
                            .type(.sm)
                            .foregroundStyle(Theme.textMuted)
                            .padding(.vertical, 10)
                            .listRowBackground(Theme.bgPrimary)
                            .listRowSeparator(.hidden)
                    }
                } header: {
                    header(editMode.isEditing ? "Drag to reorder" : "Channels")
                }
                if !rooms.isEmpty, !editMode.isEditing {
                    Section {
                        ForEach(rooms) { room in
                            Button { actions.sheet = .channel(room.id) } label: {
                                line(icon: .voice, name: room.name, detail: room.isLocked ? "Locked" : nil)
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 12))
                            .listRowBackground(Theme.bgPrimary)
                            .listRowSeparatorTint(Theme.border)
                            .accessibilityIdentifier("admin-room-\(room.name)")
                        }
                    } header: {
                        header("Rooms")
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .environment(\.editMode, $editMode)
            .overlay {
                if rows.isEmpty {
                    Text("No channels yet. Create one with the plus above.").type(.md).foregroundStyle(Theme.textMuted)
                }
            }
        }
        .background(Theme.bgPrimary)
        .toolbar(.hidden, for: .navigationBar)
        #if DEBUG
        // For looking at screens: `-FluxEditOrder YES` shows the handles.
        .task { if UserDefaults.standard.bool(forKey: "FluxEditOrder") { editMode = .active } }
        #endif
    }

    private func channelRow(_ row: ChannelRow) -> some View {
        let category = row.channel.type == .category
        return Button {
            if !editMode.isEditing { actions.sheet = .channel(row.channel.id) }
        } label: {
            line(icon: category ? .folder : .hash, name: row.channel.name, detail: nil, header: category)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16 + CGFloat(row.depth) * 18, bottom: 0, trailing: 12))
        .listRowBackground(Theme.bgPrimary)
        .listRowSeparatorTint(Theme.border)
        .contextMenu { ChannelManageItems(channel: row.channel) }
        .accessibilityLabel(category ? "Category \(row.channel.name)" : row.channel.name)
        .accessibilityIdentifier("admin-channel-\(row.channel.name)")
    }

    private func line(icon: Icon, name: String, detail: String?, header: Bool = false) -> some View {
        HStack(spacing: 10) {
            IconView(icon: icon, size: 16).foregroundStyle(Theme.textMuted)
            Text(name)
                .type(header ? .sm : .md, header ? .semibold : .regular)
                .foregroundStyle(header ? Theme.textSecondary : Theme.textPrimary)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let detail { Text(detail).type(.sm).foregroundStyle(Theme.textMuted) }
            if !editMode.isEditing { IconView(icon: .chevronRight, size: 14).foregroundStyle(Theme.textMuted) }
        }
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func header(_ title: String) -> some View {
        Text(title)
            .type(.label)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 12)
            .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 6, trailing: 16))
    }
}
