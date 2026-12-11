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
                .type(.sm)
                .foregroundStyle(Theme.textMuted)
        }
    }
}

/// A message passed on from elsewhere, as it was, in the desktop's frame (ForwardFrame.tsx): its
/// text and files, then who wrote it, where and when ("maya in general · ...", and "according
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
                IconView(icon: .forward, size: 12)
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
/// accent tint with a check; a tap on one says who chose it. The server sends the results only
/// then. Its author (or an admin) can end it early; it closes at its time without waiting for the
/// server, and asks for the results if they don't come.
struct PollView: View {
    let poll: Poll
    let me: String
    var canEnd = false
    /// The voters' names, for who chose an answer.
    var voterNames: [String: String] = [:]
    /// The answers voted for: one, or several in a poll that takes several; none takes the vote back.
    let vote: ([Int]) -> Void
    var end: () -> Void = {}
    /// Its time is up and the results haven't come over the gateway.
    var refresh: () -> Void = {}
    @State private var picked: Set<Int> = []
    @State private var now = Date()
    @State private var confirmingEnd = false
    /// The answer whose voters show under it.
    @State private var shownVoters: Int?

    private var endsAt: Date? { Timestamp.parse(poll.endsAt) }
    private var ended: Bool { poll.ended || (endsAt.map { now >= $0 } ?? false) }
    private var voted: Bool { poll.results?.contains { $0.voterIds.contains(me) } ?? false }
    private var showsResults: Bool { poll.results != nil && (voted || ended) }

    var body: some View {
        card
            .task(id: poll.ended) { await tick() }
            .alert("End poll", isPresented: $confirmingEnd) {
                Button("Cancel", role: .cancel) {}
                Button("End poll") { end() }
            } message: {
                Text("Voting stops now, and everyone sees the results.")
            }
    }

    /// The line under it counts down; at its end the card closes, and the results are asked for
    /// when they haven't come a moment later.
    private func tick() async {
        var tries = 0
        while !Task.isCancelled {
            now = Date()
            guard let endsAt else { return }
            if poll.ended, poll.results != nil { return }
            if now >= endsAt {
                guard tries < 3 else { return }
                tries += 1
                try? await Task.sleep(for: .seconds(2))
                if !(poll.ended && poll.results != nil) { refresh() }
                continue
            }
            try? await Task.sleep(for: .seconds(min(30, max(0.05, endsAt.timeIntervalSinceNow + 0.05))))
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(poll.question)
                .type(.lg, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            if !showsResults, !ended {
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
            ViewThatFits(in: .horizontal) {
                footer(stacked: false)
                footer(stacked: true)
            }
            .padding(.top, 12)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 16)
        .frame(maxWidth: 440, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .padding(.top, 4)
    }

    /// "4 votes · 24 hours left", then End poll and Vote (or Remove vote); stacked at large text.
    @ViewBuilder
    private func footer(stacked: Bool) -> some View {
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        layout {
            Text(PollText.status(voterCount: poll.voterCount, ended: ended, secondsLeft: endsAt?.timeIntervalSince(now) ?? 0))
                .type(.sm)
                .monospacedDigit()
                .foregroundStyle(Theme.textMuted)
                .frame(maxWidth: stacked ? nil : .infinity, alignment: .leading)
                .fixedSize(horizontal: !stacked, vertical: false)
            if !ended {
                HStack(spacing: 8) {
                    if canEnd {
                        Button("End poll") { confirmingEnd = true }
                            .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                            .accessibilityIdentifier("poll-end")
                    }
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
                .fixedSize()
            }
        }
        .frame(minHeight: 32)
    }

    @ViewBuilder
    private func answer(_ index: Int) -> some View {
        let label = poll.answers[index]
        if showsResults, let results = poll.results, results.indices.contains(index) {
            let tally = results[index]
            let share = poll.voterCount > 0 ? Double(tally.count) / Double(poll.voterCount) : 0
            let mine = tally.voterIds.contains(me)
            let who = PollText.chosenBy(tally.voterIds, me: me) { voterNames[$0] ?? "Someone" }
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    guard tally.count > 0 else { return }
                    withAnimation(Motion.move) { shownVoters = shownVoters == index ? nil : index }
                } label: {
                    HStack(spacing: 12) {
                        Text(label).type(.md).foregroundStyle(Theme.textPrimary)
                        if mine { IconView(icon: .check, size: 16).foregroundStyle(Theme.accent).padding(.leading, -4).transition(.pop) }
                        Spacer(minLength: 8)
                        // The counts roll as votes come in.
                        Text("\(tally.count)").type(.sm).monospacedDigit().foregroundStyle(Theme.textMuted)
                            .rolling(tally.count)
                        Text("\(Int((share * 100).rounded()))%")
                            .type(.sm, .medium)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textPrimary)
                            .rolling(Int((share * 100).rounded()))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                    .background(alignment: .leading) {
                        GeometryReader { box in
                            Rectangle()
                                .fill(mine ? Theme.accentSoft : Theme.modifierActive)
                                .frame(width: max(0, box.size.width * share))
                                .animation(Motion.move, value: share)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusXS))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusXS).strokeBorder(Theme.border))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(label), \(tally.count) \(tally.count == 1 ? "vote" : "votes")\(mine ? ", your vote" : "")")
                .accessibilityValue(tally.count > 0 ? who : "")
                if shownVoters == index, tally.count > 0 {
                    // Down from the answer it names the voters of, and back up into it.
                    Text(who)
                        .type(.xs)
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, 12)
                        .accessibilityHidden(true)
                        .transition(.row)
                }
            }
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
                        .foregroundStyle(ended ? Theme.textSecondary : Theme.textPrimary)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusXS).strokeBorder(checked ? Theme.accentLine : Theme.border))
                .contentShape(Rectangle())
            }
            .buttonStyle(RowButtonStyle(radius: Theme.radiusXS))
            .disabled(ended)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .accessibilityIdentifier("poll-answer-\(index)")
        }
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
                    if checked { IconView(icon: .check, size: 12).foregroundStyle(Theme.onAccent).transition(.pop) }
                } else {
                    Circle().strokeBorder(checked ? Theme.accent : Theme.textMuted, lineWidth: 1.5)
                    if checked { Circle().fill(Theme.accent).frame(width: 8, height: 8).transition(.pop) }
                }
            }
            // The tick or dot pops in as the box or ring takes the accent.
            .animation(Motion.enterSmall, value: checked)
            .frame(width: 18, height: 18)
        }
    }
}
