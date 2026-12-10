import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// What a message's sheet (or its swipe, or a screen reader's actions) asks the screen to do.
enum MessageAction: Equatable {
    case react(String)
    /// The whole picker, once the sheet has gone.
    case moreReactions
    /// In a channel: its thread, started from it if it has none. In a thread: a reply that quotes it.
    case reply
    case toggleFollow
    case edit
    case forward
    case togglePin
    case copyText
    case copyLink(String)
    /// A masked link asks first, as a tap on it does; one the text spells out opens.
    case openLink(String, masked: Bool)
    /// Its first photo, in the viewer that goes through the channel's pictures.
    case openImage
    case saveImages
    case removeEmbeds
    case delete
}

/// What a long press on a message offers, as the desktop's message menu does (messageActions.tsx):
/// a reaction first, then Reply in thread (in a channel, where a reply goes in the message's
/// thread) or Reply (in a thread, quoting it), Follow thread for one it started, Edit message,
/// Forward and Pin; Copy text, Copy link, Open link, Open image and Save image; then Remove embeds
/// and Delete message last, in red. Each part shows only when the desktop would offer it.
///
/// The desktop's link and image entries are for what the pointer is on; a long press is on the
/// whole message, so they are for its first link as the text draws it and its photos.
struct MessageActionsSheet: View {
    let message: Message
    let caps: MessageCapabilities
    let quick: [String]
    /// The reactions already yours, which a tap takes back.
    let chosen: Set<String>
    /// The message holds photos, which Open image shows and Save image keeps.
    let photos: Int
    let perform: (MessageAction) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var height: CGFloat = 420

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                reactions
                ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                    VStack(spacing: 0) {
                        ForEach(group, id: \.label) { entry in row(entry) }
                    }
                    .padding(4)
                    .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgSecondary))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                }
            }
            .padding([.horizontal, .top], 16)
            .padding(.bottom, 8)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        // Its content, exactly: at large text sizes it scrolls within the screen.
        .presentationDetents([.height(height)])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.hidden)
    }

    private var reactions: some View {
        HStack(spacing: 0) {
            ForEach(quick, id: \.self) { emoji in
                let isChosen = chosen.contains(emoji)
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    perform(.react(emoji))
                    dismiss()
                } label: {
                    Text(verbatim: emoji)
                        .font(.system(size: 24))
                        .frame(width: 48, height: 48)
                        .background(Circle().fill(isChosen ? Theme.accentSoft : Theme.bgHover))
                        .overlay(Circle().strokeBorder(isChosen ? Theme.accentLine : Theme.border))
                }
                .accessibilityLabel(isChosen ? "Remove \(emoji)" : "React with \(emoji)")
                .frame(maxWidth: .infinity)
            }
            Button {
                perform(.moreReactions)
                dismiss()
            } label: {
                IconView(icon: .react, size: 22)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 48, height: 48)
                    .background(Circle().fill(Theme.bgHover))
                    .overlay(Circle().strokeBorder(Theme.border))
            }
            .accessibilityLabel("Add reaction")
            .accessibilityIdentifier("more-reactions")
            .frame(maxWidth: .infinity)
        }
    }

    struct Entry {
        let icon: Icon
        let label: String
        var danger = false
        let action: MessageAction
    }

    /// The desktop's order, its separators between the groups.
    private var groups: [[Entry]] {
        var first: [Entry] = []
        if caps.canThread {
            // In a channel a reply goes in the message's thread: one entry for both.
            first.append(Entry(icon: .reply, label: "Reply in thread", action: .reply))
        } else if caps.canReply {
            first.append(Entry(icon: .reply, label: "Reply", action: .reply))
        }
        if caps.canThread, caps.hasThread {
            first.append(caps.followingThread
                ? Entry(icon: .bellOff, label: "Unfollow thread", action: .toggleFollow)
                : Entry(icon: .bell, label: "Follow thread", action: .toggleFollow))
        }
        if caps.canEdit { first.append(Entry(icon: .edit, label: "Edit message", action: .edit)) }
        if caps.canForward { first.append(Entry(icon: .forward, label: "Forward", action: .forward)) }
        if caps.canPin {
            first.append(caps.pinned
                ? Entry(icon: .pinOff, label: "Unpin message", action: .togglePin)
                : Entry(icon: .pin, label: "Pin message", action: .togglePin))
        }
        var copy: [Entry] = []
        if caps.hasText { copy.append(Entry(icon: .copy, label: "Copy text", action: .copyText)) }
        if let link = caps.links.first {
            copy.append(Entry(icon: .link, label: "Copy link", action: .copyLink(link)))
            copy.append(Entry(icon: .externalLink, label: "Open link", action: .openLink(link, masked: caps.maskedLinks.contains(link))))
        }
        if photos > 0 {
            copy.append(Entry(icon: .photo, label: "Open image", action: .openImage))
            copy.append(Entry(icon: .imageDown, label: photos == 1 ? "Save image" : "Save \(photos) images", action: .saveImages))
        }
        var last: [Entry] = []
        if caps.canRemoveEmbeds { last.append(Entry(icon: .close, label: "Remove embeds", action: .removeEmbeds)) }
        if caps.canDelete { last.append(Entry(icon: .delete, label: "Delete message", danger: true, action: .delete)) }
        return [first, copy, last].filter { !$0.isEmpty }
    }

    private func row(_ entry: Entry) -> some View {
        Button {
            dismiss()
            perform(entry.action)
        } label: {
            HStack(spacing: 12) {
                IconView(icon: entry.icon, size: 18)
                    .foregroundStyle(entry.danger ? Theme.danger : Theme.textSecondary)
                Text(entry.label).type(.md)
                Spacer()
            }
            .foregroundStyle(entry.danger ? Theme.danger : Theme.textPrimary)
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(MenuRowStyle(danger: entry.danger))
        .accessibilityIdentifier("action-\(entry.label)")
    }

    /// A menu row: the raised hover color while pressed (the danger tint on the red one).
    struct MenuRowStyle: ButtonStyle {
        let danger: Bool

        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .background(RoundedRectangle(cornerRadius: Theme.radiusSmall)
                    .fill(configuration.isPressed ? (danger ? Theme.dangerSoft : Theme.bgHover) : .clear))
        }
    }
}

/// Who reacted to a message, as the desktop's chip says it on hover ("Taco reacted by noah, tim
/// and 3 others"): on the phone a long press on a chip opens it, one tab per emoji.
struct ReactorsSheet: View {
    let groups: [ReactionGroup]
    let initial: String
    let nameOf: (String) -> String
    let imageOf: (String) -> String?
    let me: String
    @State private var selected: String = ""

    var body: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(groups) { group in
                        let active = group.emoji == selected
                        Button { selected = group.emoji } label: {
                            HStack(spacing: 6) {
                                Text(verbatim: group.emoji).font(.system(size: 17))
                                Text("\(group.count)").type(.sm, .medium).monospacedDigit()
                            }
                            .foregroundStyle(active ? Theme.accent : Theme.textSecondary)
                            .padding(.horizontal, 10)
                            .frame(height: 34)
                            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(active ? Theme.accentSoft : Theme.bgSecondary))
                            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(active ? Theme.accentLine : Theme.border))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(group.emoji), \(group.count)")
                        .accessibilityAddTraits(active ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 16)
            }
            .padding(.vertical, 12)
            Theme.border.frame(height: 1)
            let people = groups.first { $0.emoji == selected }?.userIds ?? []
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(people, id: \.self) { userId in
                        HStack(spacing: 12) {
                            Avatar(name: nameOf(userId), url: imageOf(userId), size: 32)
                            Text(userId == me ? "\(nameOf(userId)) (you)" : nameOf(userId))
                                .type(.md, .medium)
                                .foregroundStyle(Theme.textPrimary)
                            Spacer()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: 48)
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(.vertical, 8)
            }
        }
        .background(Theme.bgSecondary)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgSecondary)
        .onAppear { if selected.isEmpty { selected = initial } }
        .accessibilityIdentifier("reactors")
    }
}
