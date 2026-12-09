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

/// A message passed on from elsewhere, as it was, in the desktop's frame (ForwardFrame.tsx): its
/// text and files, then who wrote it, where and when ("maya in #general · ...", and "according
/// to" the forwarder when the reader can't see the original).
struct ForwardView: View {
    let forward: Forward
    let blocks: [Markdown.Block]
    let files: [AttachmentFile]
    let source: String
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
                    if !blocks.isEmpty {
                        MessageBlocks(blocks: blocks, context: context, edited: forward.editedAt != nil)
                    }
                    if !files.isEmpty {
                        MessageAttachments(files: files, media: RowMedia(api: media.api, previews: media.previews, width: media.width - 14),
                                           actions: actions)
                            .padding(.top, 4)
                    }
                    Text(source)
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                        .padding(.top, 2)
                }
                .padding(.leading, 12)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 2)
    }
}

/// A poll as the desktop's card (polls.css): its question, "Select one answer", the answers as rows
/// with a radio or checkbox look, then "4 votes · 24 hours left" and Vote once one is picked. After
/// you vote, or once it ends, each row shows its share as a quiet bar behind it, yours in the
/// accent tint with a check. The server sends the results only then.
struct PollView: View {
    let poll: Poll
    let me: String
    /// The answers voted for: one, or several in a poll that takes several; none takes the vote back.
    let vote: ([Int]) -> Void
    @State private var picked: Set<Int> = []

    private var voted: Bool { poll.results?.contains { $0.voterIds.contains(me) } ?? false }
    private var showsResults: Bool { poll.results != nil && (voted || poll.ended) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(poll.question)
                .type(.lg, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            if !showsResults, !poll.ended {
                Text(poll.multi ? "Select one or more answers" : "Select one answer")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
            }
            VStack(spacing: 6) {
                ForEach(poll.answers.indices, id: \.self) { index in
                    answer(index)
                }
            }
            .padding(.top, 12)
            HStack(spacing: 8) {
                Text(status)
                    .type(.sm)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if !poll.ended {
                    if voted {
                        Button("Remove vote") { vote([]) }
                            .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                    } else {
                        Button("Vote") {
                            vote(picked.sorted())
                            picked = []
                        }
                        .buttonStyle(FluxButtonStyle(variant: .primary, height: 32, fullWidth: false))
                        .disabled(picked.isEmpty)
                        .accessibilityIdentifier("poll-vote")
                    }
                }
            }
            .frame(minHeight: 32)
            .padding(.top, 12)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 16)
        .frame(maxWidth: 440, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .padding(.top, 4)
    }

    @ViewBuilder
    private func answer(_ index: Int) -> some View {
        let label = poll.answers[index]
        if showsResults, let results = poll.results, results.indices.contains(index) {
            let tally = results[index]
            let share = poll.voterCount > 0 ? Double(tally.count) / Double(poll.voterCount) : 0
            let mine = tally.voterIds.contains(me)
            HStack(spacing: 12) {
                Text(label).type(.md).foregroundStyle(Theme.textPrimary)
                if mine { IconView(icon: .check, size: 16).foregroundStyle(Theme.accent).padding(.leading, -4) }
                Spacer(minLength: 8)
                Text("\(tally.count)").type(.sm).monospacedDigit().foregroundStyle(Theme.textMuted)
                Text("\(Int((share * 100).rounded()))%")
                    .type(.sm, .medium)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
            .background(alignment: .leading) {
                GeometryReader { box in
                    Rectangle()
                        .fill(mine ? Theme.accentSoft : Theme.modifierActive)
                        .frame(width: max(0, box.size.width * share))
                        .animation(.easeOut(duration: 0.22), value: share)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusXS))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusXS).strokeBorder(Theme.border))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(label), \(tally.count) \(tally.count == 1 ? "vote" : "votes")\(mine ? ", your vote" : "")")
        } else {
            let checked = picked.contains(index)
            Button {
                if poll.multi {
                    if checked { picked.remove(index) } else { picked.insert(index) }
                } else {
                    picked = checked ? [] : [index]
                }
            } label: {
                HStack(spacing: 12) {
                    Check(multi: poll.multi, checked: checked)
                    Text(label)
                        .type(.md)
                        .foregroundStyle(poll.ended ? Theme.textSecondary : Theme.textPrimary)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusXS).strokeBorder(checked ? Theme.accentLine : Theme.border))
                .contentShape(Rectangle())
            }
            .buttonStyle(RowButtonStyle(radius: Theme.radiusXS))
            .disabled(poll.ended)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .accessibilityIdentifier("poll-answer-\(index)")
        }
    }

    /// "12 votes · 3 hours left", or "Ended · 12 votes".
    private var status: String {
        let votes = "\(poll.voterCount) \(poll.voterCount == 1 ? "vote" : "votes")"
        if poll.ended { return "Ended \u{00B7} \(votes)" }
        guard let ends = Timestamp.parse(poll.endsAt) else { return votes }
        return "\(votes) \u{00B7} \(Self.timeLeft(ends.timeIntervalSinceNow))"
    }

    /// Days from a day and a half on, hours from an hour, else minutes (at least one): pollText.ts.
    static func timeLeft(_ seconds: TimeInterval) -> String {
        func plural(_ n: Int, _ one: String, _ many: String) -> String { "\(n) \(n == 1 ? one : many)" }
        if seconds >= 1.5 * 86_400 { return "\(plural(Int((seconds / 86_400).rounded()), "day", "days")) left" }
        if seconds >= 3600 { return "\(plural(Int((seconds / 3600).rounded()), "hour", "hours")) left" }
        return "\(plural(min(59, max(1, Int((seconds / 60).rounded(.up)))), "minute", "minutes")) left"
    }

    /// The radio (a ring, an accent dot when picked) or the checkbox.
    private struct Check: View {
        let multi: Bool
        let checked: Bool

        var body: some View {
            ZStack {
                if multi {
                    RoundedRectangle(cornerRadius: Theme.radiusXS)
                        .fill(checked ? Theme.accent : .clear)
                    RoundedRectangle(cornerRadius: Theme.radiusXS)
                        .strokeBorder(checked ? Theme.accent : Theme.textMuted, lineWidth: 1.5)
                    if checked { IconView(icon: .check, size: 12).foregroundStyle(Theme.onAccent) }
                } else {
                    Circle().strokeBorder(checked ? Theme.accent : Theme.textMuted, lineWidth: 1.5)
                    if checked { Circle().fill(Theme.accent).frame(width: 8, height: 8) }
                }
            }
            .frame(width: 18, height: 18)
        }
    }
}
