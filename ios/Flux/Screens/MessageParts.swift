import FluxChat
import FluxProtocol
import SwiftUI

/// A sticker as the row shows it: its picture, at most 160 points on its long side.
struct StickerArt: Equatable {
    let name: String
    let url: URL
    let width: Int?
    let height: Int?
}

struct StickerView: View {
    /// Nil when the community no longer has it (or its list hasn't come yet).
    let art: StickerArt?

    var body: some View {
        if let art {
            let size = MediaSize.fit(art.width, art.height, in: CGSize(width: 160, height: 160), fallback: CGSize(width: 1, height: 1))
            RemoteImage(url: art.url, maxPixel: 480) { Color.clear }
                .scaledToFit()
                .frame(width: size.width, height: size.height)
                .accessibilityLabel("Sticker: \(art.name)")
                .padding(.top, 4)
        } else {
            Text("Sticker")
                .type(.md)
                .italic()
                .foregroundStyle(Theme.textMuted)
        }
    }
}

/// A message passed on from elsewhere, as it was: who wrote it, its text and files, and where
/// it came from when that isn't a channel the reader can see.
struct ForwardView: View {
    let forward: Forward
    let blocks: [Markdown.Block]
    let files: [AttachmentFile]
    let context: BodyContext
    let media: RowMedia
    let actions: MessageListActions

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: "arrowshape.turn.up.right")
                    .font(.system(size: 11, weight: .semibold))
                Text("Forwarded")
                    .type(.xs, .medium)
            }
            .foregroundStyle(Theme.textMuted)
            .accessibilityElement(children: .combine)
            HStack(alignment: .top, spacing: 0) {
                RoundedRectangle(cornerRadius: 1)
                    .fill(Theme.textPrimary.opacity(0.2))
                    .frame(width: 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(forward.authorName)
                        .type(.sm, .semibold)
                        .foregroundStyle(Theme.textSecondary)
                    if !blocks.isEmpty {
                        MessageBlocks(blocks: blocks, context: context)
                    }
                    if !files.isEmpty {
                        MessageAttachments(files: files, media: RowMedia(api: media.api, previews: media.previews, width: media.width - 14),
                                           actions: actions)
                            .padding(.top, 4)
                    }
                    if let place = forward.place {
                        Text("From \(place)")
                            .type(.xs)
                            .foregroundStyle(Theme.textMuted)
                            .padding(.top, 2)
                    }
                }
                .padding(.leading, 12)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 2)
    }
}

/// A poll: its question and answers. Before you vote an answer is a button; after, or once it
/// has ended, each shows its share of the votes. The server sends the results only then.
struct PollView: View {
    let poll: Poll
    let me: String
    let vote: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(poll.question)
                .type(.lg, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(poll.answers.indices, id: \.self) { index in
                answer(index)
            }
            Text(footer)
                .type(.xs)
                .foregroundStyle(Theme.textMuted)
        }
        .padding(12)
        .frame(maxWidth: 360, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .padding(.top, 4)
    }

    @ViewBuilder
    private func answer(_ index: Int) -> some View {
        let label = poll.answers[index]
        if let results = poll.results, results.indices.contains(index) {
            let tally = results[index]
            let share = poll.voterCount > 0 ? Double(tally.count) / Double(poll.voterCount) : 0
            let mine = tally.voterIds.contains(me)
            ZStack(alignment: .leading) {
                GeometryReader { box in
                    RoundedRectangle(cornerRadius: Theme.radiusSmall)
                        .fill(mine ? Theme.accentSoft : Theme.bgHover)
                        .frame(width: max(0, box.size.width * share))
                }
                HStack {
                    Text(label).type(.md, mine ? .semibold : .regular).foregroundStyle(Theme.textPrimary)
                    Spacer(minLength: 8)
                    Text("\(Int((share * 100).rounded()))%")
                        .type(.sm, .medium)
                        .monospacedDigit()
                        .foregroundStyle(mine ? Theme.accent : Theme.textSecondary)
                }
                .padding(.horizontal, 10)
            }
            .frame(height: 36)
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(mine ? Theme.accentLine : Theme.border))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(label), \(tally.count) \(tally.count == 1 ? "vote" : "votes")\(mine ? ", your vote" : "")")
        } else {
            Button { vote(index) } label: {
                Text(label)
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.horizontal, 10)
                    .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(poll.ended)
            .accessibilityIdentifier("poll-answer-\(index)")
        }
    }

    private var footer: String {
        let votes = "\(poll.voterCount) \(poll.voterCount == 1 ? "vote" : "votes")"
        if poll.ended { return "\(votes) · Final results" }
        if let ends = Timestamp.parse(poll.endsAt) {
            return "\(votes) · Ends \(ends.formatted(.relative(presentation: .named)))"
        }
        return votes
    }
}
