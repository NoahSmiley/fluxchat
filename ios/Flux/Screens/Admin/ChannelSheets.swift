import FluxChat
import FluxProtocol
import SwiftUI

/// Create channel, as the desktop's dialog: a text channel or a category (while categories may
/// nest that deep), its name typed the server's way (lowercase, dashes for spaces), and where it goes.
struct CreateChannelSheet: View {
    let parentId: String?
    @State var type: ChannelKind
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var parent: String?
    @State private var problem: String?
    @State private var creating = false
    @FocusState private var focused: Bool

    init(parentId: String?, type: ChannelKind) {
        self.parentId = parentId
        _type = State(initialValue: type)
        _parent = State(initialValue: parentId)
    }

    var body: some View {
        let noun = type == .category ? "category" : "channel"
        let categoriesAllowed = ChannelReorder.canCreateCategory(under: parent, in: chat.channels)
        SheetPage(title: "Create \(noun)") {
            if categoriesAllowed || type == .category {
                Picker("Type", selection: $type) {
                    Text("Text channel").tag(ChannelKind.text)
                    Text("Category").tag(ChannelKind.category)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .accessibilityIdentifier("create-type")
            }
            VStack(alignment: .leading, spacing: 6) {
                Text("Name").type(.label).foregroundStyle(Theme.textMuted)
                FormField(placeholder: type == .category ? "category-name" : "new-channel", text: $name, invalid: problem != nil,
                          id: "new-channel-name")
                    .focused($focused)
                    .submitLabel(.done)
                    .onSubmit(create)
                    .onChange(of: name) { _, typed in
                        let clean = Naming.channelName(typed)
                        if clean != typed { name = clean }
                        problem = nil
                    }
                Text("Lowercase, with dashes for spaces.").type(.xs).foregroundStyle(Theme.textMuted)
            }
            .padding(.horizontal, 16)
            .padding(.top, 16)
            FormSection("In") {
                CategoryPicker(selection: $parent, choices: choices, id: "create-parent")
            }
            FormError(message: problem)
            Button(creating ? "Creating" : "Create \(noun)", action: create)
                .buttonStyle(FluxButtonStyle(variant: .primary, height: 40))
                .disabled(creating || name.trimmingCharacters(in: .whitespaces).isEmpty)
                .padding(16)
                .accessibilityIdentifier("create-confirm")
        }
        .presentationDetents([.large])
        .onAppear { focused = true }
        .onChange(of: type) { if type == .category, !ChannelReorder.canCreateCategory(under: parent, in: chat.channels) { parent = nil } }
    }

    /// Any category for a channel; for a category, only where it may still nest.
    private var choices: [Channel?] {
        let categories = chat.channelRows.map(\.channel).filter { $0.type == .category }
        return [nil] + (type == .category ? categories.filter { ChannelReorder.canCreateCategory(under: $0.id, in: chat.channels) } : categories)
    }

    private func create() {
        guard !creating else { return }
        creating = true
        problem = nil
        Task {
            defer { creating = false }
            do {
                try await Management(chat: chat, service: session.api).createChannel(name, type: type, parentId: parent)
                dismiss()
            } catch {
                problem = (error as? ManagementError)?.message
            }
        }
    }
}

/// A menu of where something goes: the top, or a category.
struct CategoryPicker: View {
    @Binding var selection: String?
    let choices: [Channel?]
    let id: String
    @Environment(ChatStore.self) private var chat

    var body: some View {
        Menu {
            Picker("Category", selection: $selection) {
                ForEach(choices, id: \.?.id) { choice in
                    Text(choice.map(path) ?? "No category").tag(choice?.id)
                }
            }
        } label: {
            FormRow(icon: .folder, "Category") {
                HStack(spacing: 4) {
                    RowValue(selection.flatMap { chat.channel($0) }.map(path) ?? "No category")
                    IconView(icon: .chevronDown, size: 14).foregroundStyle(Theme.textMuted)
                }
            }
        }
        .accessibilityIdentifier(id)
    }

    /// "projects / archive" for one inside another.
    private func path(_ category: Channel) -> String {
        var names = [category.name]
        var next = category.parentId
        while let id = next, let parent = chat.channel(id), names.count < 4 {
            names.insert(parent.name, at: 0)
            next = parent.parentId
        }
        return names.joined(separator: " / ")
    }
}

/// A channel's, category's or room's settings: its name, where it is, what it notifies you
/// about, and deleting it. A room's: its name, whether it is locked, its sound quality.
struct ChannelSettingsSheet: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var problem: String?
    @State private var saving = false
    @State private var deleting = false
    @State private var notifications = false
    @State private var deletingRoom = false

    static let bitrates = [64, 96, 128, 192, 256, 320, 384, 512]

    var body: some View {
        Group {
            if let channel = chat.channel(channelId) {
                let room = channel.isRoom || channel.type == .voice
                let noun = room ? "Room" : channel.type == .category ? "Category" : "Channel"
                SheetPage(title: "\(noun) settings") {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Name").type(.label).foregroundStyle(Theme.textMuted)
                        HStack(spacing: 8) {
                            FormField(placeholder: channel.name, text: $name, invalid: problem != nil, id: "channel-name-field")
                                .submitLabel(.done)
                                .onSubmit { save(channel) }
                                .onChange(of: name) { _, typed in
                                    if !room {
                                        let clean = Naming.channelName(typed)
                                        if clean != typed { name = clean }
                                    }
                                    problem = nil
                                }
                            Button(saving ? "Saving" : "Save") { save(channel) }
                                .buttonStyle(FluxButtonStyle(variant: .primary, height: 44, fullWidth: false))
                                .disabled(saving || name.trimmingCharacters(in: .whitespaces).isEmpty || name == channel.name)
                                .accessibilityIdentifier("channel-save")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 16)
                    FormError(message: problem)

                    if room {
                        roomSettings(channel)
                    } else {
                        if chat.powers.channels {
                            FormSection("Where") {
                                CategoryPicker(selection: Binding(get: { channel.parentId.flatMap { chat.channel($0) }?.id }, set: { parent in
                                    run { try await manage.move(channel.id, to: parent) }
                                }), choices: ChannelReorder.parentChoices(for: channel, in: chat.channels), id: "channel-category")
                            }
                        }
                        FormSection {
                            Button { notifications = true } label: {
                                FormRow(icon: .bell, "Notifications") {
                                    RowChevron(value: NotificationChoices.summary(NotificationTarget(channel), parent: channel.parentId,
                                                                                  in: chat.notificationSettings))
                                }
                            }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("channel-notifications")
                        }
                        if chat.powers.channels {
                            FormSection(footer: channel.type == .category ? "Removes it, the channels inside it and their messages."
                                        : "Removes it and all of its messages.") {
                                Button { deleting = true } label: {
                                    FormRow(icon: .delete, "Delete \(noun.lowercased())", tone: Theme.danger)
                                }
                                .buttonStyle(RowButtonStyle())
                                .accessibilityIdentifier("channel-delete")
                            }
                        }
                    }
                }
                .sheet(isPresented: $deleting) { DeleteChannelSheet(channelId: channel.id) }
                .sheet(isPresented: $notifications) { ChannelNotificationsSheet(channelId: channel.id) }
                .alert("Delete \(channel.name)", isPresented: $deletingRoom) {
                    Button("Cancel", role: .cancel) {}
                    Button("Delete room", role: .destructive) {
                        run {
                            try await manage.deleteChannel(channel.id)
                            dismiss()
                        }
                    }
                } message: {
                    Text("Everyone in it leaves the call. This can't be undone.")
                }
                .onAppear { if name.isEmpty { name = channel.name } }
            } else {
                // Deleted, here or by someone else.
                Color.clear.onAppear { dismiss() }
            }
        }
        .presentationDetents([.large])
    }

    @ViewBuilder
    private func roomSettings(_ room: Channel) -> some View {
        FormSection("Room", footer: "Only the people you let in can join a locked room.") {
            FormToggle(icon: .lock, label: "Locked", isOn: Binding(get: { room.isLocked }, set: { on in
                Sounds.shared.play(on ? .lock : .unlock)
                run { try await manage.setLocked(room.id, on) }
            }), id: "room-locked")
            RowDivider()
            Menu {
                Picker("Bitrate", selection: Binding(get: { (room.bitrate ?? 256_000) / 1000 }, set: { kbps in
                    run { try await manage.setBitrate(room.id, kbps * 1000) }
                })) {
                    ForEach(Self.bitrates, id: \.self) { Text("\($0) kbps").tag($0) }
                }
            } label: {
                FormRow(icon: .voice, "Bitrate", detail: "Higher sounds better and uses more data.") {
                    HStack(spacing: 4) {
                        RowValue("\((room.bitrate ?? 256_000) / 1000) kbps")
                        IconView(icon: .chevronDown, size: 14).foregroundStyle(Theme.textMuted)
                    }
                }
            }
            .accessibilityIdentifier("room-bitrate")
        }
        FormSection {
            Button { deletingRoom = true } label: { FormRow(icon: .delete, "Delete room", tone: Theme.danger) }
                .buttonStyle(RowButtonStyle())
                .accessibilityIdentifier("room-delete")
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        problem = nil
        Task {
            do { try await work() } catch { problem = (error as? ManagementError)?.message }
        }
    }

    private func save(_ channel: Channel) {
        guard !saving else { return }
        saving = true
        run {
            defer { saving = false }
            try await manage.renameChannel(channel.id, to: name)
        }
    }
}

/// Asks for the channel's name before deleting it, as the desktop does: it takes every message
/// with it (a category, the channels inside it too), and can't be undone.
struct DeleteChannelSheet: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""
    @State private var problem: String?
    @State private var deleting = false
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if let channel = chat.channel(channelId) {
                let category = channel.type == .category
                let matches = typed.lowercased() == channel.name.lowercased()
                SheetPage(title: category ? "Delete category" : "Delete channel") {
                    Text("\(Text(channel.name).fontWeight(.semibold).foregroundStyle(Theme.textPrimary)) \(category ? "will be deleted, with every channel inside it and all of their messages." : "will be deleted, with all of its messages.") This can't be undone.")
                        .type(.md)
                        .foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 16)
                        .padding(.top, 16)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(category ? "Category name" : "Channel name").type(.label).foregroundStyle(Theme.textMuted)
                        FormField(placeholder: "Type the name", text: $typed,
                                  invalid: !typed.isEmpty && !channel.name.lowercased().hasPrefix(typed.lowercased()), id: "delete-confirm-field")
                            .focused($focused)
                    }
                    .padding(16)
                    FormError(message: problem)
                    Button(deleting ? "Deleting" : (category ? "Delete category" : "Delete channel")) {
                        deleting = true
                        problem = nil
                        Task {
                            defer { deleting = false }
                            do {
                                try await Management(chat: chat, service: session.api).deleteChannel(channel.id)
                                dismiss()
                            } catch {
                                problem = (error as? ManagementError)?.message
                            }
                        }
                    }
                    .buttonStyle(DangerButtonStyle())
                    .disabled(!matches || deleting)
                    .padding(16)
                    .accessibilityIdentifier("delete-confirm")
                }
            } else {
                Color.clear.onAppear { dismiss() }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear { focused = true }
    }
}
