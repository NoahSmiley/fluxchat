import FluxCall
import SwiftUI

/// One person on the call's stage (src/components/voice/StageFace.tsx): their face with the
/// speaking ring, their name under it (cut at the face's column), and mute or deafen as a small
/// disc on the face's lower right, cut out of the ground: gray for others, red for your own (you
/// never talk into a muted mic unheard), saying when a moderator did it. A sharer's face carries
/// the screen mark on its lower left, which puts their stream on the stage. Someone still
/// connecting is a dimmed face with "Connecting" under the name.
///
/// A tap on the face opens their volume (the stage holds it, under the name), or their card for
/// yourself and someone connecting; a tap on the name, their card; a long press on either, their
/// menu with their card, as a long press on a person does everywhere in the app (the desktop's
/// right-click on a face is the volume, which the tap already is).
struct StageFace: View, Equatable {
    struct Item: Identifiable, Equatable {
        let person: StagePerson
        let place: StageGeometry.Place
        let strip: Bool
        /// The faces' whole box, for the scale's anchor.
        let content: CGSize
        let ground: Color
        /// Their stream is the one on the stage.
        var watching = false
        let volumeOpen: Bool
        let actions: StageActions
        /// The face was tapped: the stage opens or closes the volume.
        let tapFace: @MainActor (String) -> Void
        var id: String { person.id }

        nonisolated static func == (a: Item, b: Item) -> Bool {
            a.person == b.person && a.place == b.place && a.strip == b.strip && a.content == b.content && a.ground == b.ground
                && a.watching == b.watching && a.volumeOpen == b.volumeOpen && a.actions === b.actions
        }
    }

    let item: Item

    /// Made off the main actor when SwiftUI makes the faces there (VoiceStage.faces).
    nonisolated init(_ item: Item) {
        self.item = item
    }

    nonisolated static func == (a: StageFace, b: StageFace) -> Bool { a.item == b.item }

    private var person: StagePerson { item.person }
    private var size: CGFloat { item.place.size }
    private var nameGap: CGFloat { item.strip ? 4 : 8 }
    private var nameLine: CGFloat { item.strip ? 16 : 18 }
    private var height: CGFloat { size + nameGap + nameLine }

    var body: some View {
        VStack(spacing: nameGap) {
            face
            caption
        }
        .frame(width: item.place.column, height: height, alignment: .top)
        // Under the name, in the gap below it, so the rows don't move while someone connects. A
        // strip has no gap under its names: the dimmed face says it on its own.
        .overlay(alignment: .bottom) {
            if person.connecting && !item.strip {
                Text("Connecting")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(1)
                    .fixedSize()
                    .offset(y: 16)
                    .accessibilityHidden(true)
            }
        }
        .anchorPreference(key: StageFaceBounds.self, value: .bounds) { [person.id: $0] }
        .position(x: item.place.x + item.place.column / 2, y: item.place.y + height / 2)
        // Up 12 into their place from 0.6 of their size, about the face's middle; back down and
        // smaller as they leave, out of reach while they go.
        .transition(MotionSlide(y: Motion.travel(Motion.Travel.message), scale: Motion.reduced ? 1 : Motion.popScale, anchor: anchor)
            .moving(Motion.enter, Motion.exit))
    }

    /// The face's middle, in the faces' box (where `position` puts it).
    private var anchor: UnitPoint {
        guard item.content.width > 0, item.content.height > 0 else { return .center }
        return UnitPoint(x: (item.place.x + item.place.column / 2) / item.content.width, y: (item.place.y + size / 2) / item.content.height)
    }

    // MARK: The face

    private var face: some View {
        let adjustable = person.volume != nil
        return Button {
            if adjustable { item.tapFace(person.id) } else { item.actions.profile(person.id) }
        } label: {
            StageAvatar(name: person.name, image: person.image, size: size, talking: person.talking && !person.connecting)
                .opacity(person.connecting ? 0.4 : 1)
                // At least 44 points to touch, though a strip's face is 40.
                .padding(max(0, (44 - size) / 2))
                .contentShape(Circle())
                .padding(-max(0, (44 - size) / 2))
        }
        .buttonStyle(.plain)
        .frame(width: size, height: size)
        .personMenu(person.known ? person.id : nil)
        .accessibilityLabel(adjustable ? "Volume for \(person.name)" : "\(person.name)'s profile")
        .accessibilityValue(faceValue)
        .accessibilityAddTraits(item.volumeOpen ? .isSelected : [])
        .accessibilityIdentifier("stage-face-\(person.id)")
        .overlay(alignment: .bottomTrailing) { stateMark }
        .overlay(alignment: .bottomLeading) { streamMark }
    }

    private var faceValue: String {
        var parts: [String] = []
        if person.connecting { parts.append("Connecting") }
        if person.talking, !person.connecting { parts.append("talking") }
        if let volume = person.volume, Self.percent(volume) != 100 { parts.append("\(Self.percent(volume))%") }
        return parts.joined(separator: ", ")
    }

    static func percent(_ volume: Double) -> Int { Int((volume * 100).rounded()) }

    /// A strip's names are the extra-small step (12) where the stage's are the small one (13).
    static let stripScale: CGFloat = TypeStep.xs.size / TypeStep.sm.size

    // MARK: The marks

    /// The disc's size: 30% of the face, 20 at least; 18 in a strip.
    private var disc: CGFloat { item.strip ? 18 : max(20, size * 0.3) }
    /// 14 on faces of 72 and up, 12 below.
    private var markIcon: CGFloat { item.strip ? 12 : min(max((size - 44) / 2, 12), 14) }
    /// A disc's fill: the face's dark corner, a step off the ground.
    private var discFill: Color { item.ground == Theme.bgPrimary ? Theme.bgTertiary : Theme.bgPrimary }

    private func mark(_ icon: Icon, size iconSize: CGFloat, color: Color) -> some View {
        Circle()
            .fill(discFill)
            .overlay(Circle().strokeBorder(item.ground, lineWidth: 2))
            .overlay(IconView(icon: icon, size: iconSize).foregroundStyle(color))
            .frame(width: disc, height: disc)
    }

    @ViewBuilder private var stateMark: some View {
        if let said = person.said, !person.connecting {
            mark(person.deafened ? .headphonesOff : .micOff, size: markIcon, color: person.isSelf ? Theme.danger : Theme.textMuted)
                // On the strip's small faces the discs sit just outside the face, so the initial
                // stays readable.
                .padding([.trailing, .bottom], item.strip ? 0 : size * 0.02)
                .offset(x: item.strip ? 5 : 0, y: item.strip ? 3 : 0)
                .accessibilityElement()
                .accessibilityLabel(said)
                .accessibilityAddTraits(.isImage)
                .accessibilityIdentifier("stage-state-\(person.id)")
                .transition(.pop)
        }
    }

    @ViewBuilder private var streamMark: some View {
        if person.streaming {
            let disc = mark(.screenShare, size: 12, color: Theme.accent)
            let reach = max(0, (44 - self.disc) / 2)
            Group {
                if item.watching {
                    disc
                        .accessibilityElement()
                        .accessibilityLabel("Sharing screen")
                        .accessibilityAddTraits(.isImage)
                        .accessibilityIdentifier("stage-sharing-\(person.id)")
                } else {
                    Button { item.actions.watch(person.id) } label: {
                        // 44 points to touch around the small disc.
                        disc.padding(reach).contentShape(Rectangle()).padding(-reach)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Watch \(person.name)'s screen")
                    .accessibilityIdentifier("stage-watch-\(person.id)")
                }
            }
            .padding([.leading, .bottom], item.strip ? 0 : size * 0.02)
            .offset(x: item.strip ? -5 : 0, y: item.strip ? 3 : 0)
            .transition(.pop)
        }
    }

    // MARK: The name

    /// The name the server shows, cut at the column; a volume you changed stays beside it. A tap
    /// opens their card: 44 points tall to touch, reaching down into the gap under it.
    private var caption: some View {
        Button { item.actions.profile(person.id) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                // One font, drawn smaller in the strip (the extra-small step there): text whose font
                // changed would crossfade where it was instead of travelling with its face.
                Text(person.name)
                    .type(.sm, .medium)
                    .foregroundStyle(item.strip ? Theme.textSecondary : Theme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .scaleEffect(item.strip ? Self.stripScale : 1, anchor: .top)
                if let volume = person.volume, Self.percent(volume) != 100 {
                    Text("\(Self.percent(volume))%")
                        .type(.xs)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textMuted)
                        .fixedSize()
                        .accessibilityIdentifier("stage-volume-\(person.id)")
                }
            }
            .frame(maxWidth: .infinity, minHeight: nameLine, maxHeight: nameLine)
            .padding(.top, 4)
            .padding(.bottom, 44 - nameLine - 4)
            .contentShape(Rectangle())
            .padding(.top, -4)
            .padding(.bottom, -(44 - nameLine - 4))
        }
        .buttonStyle(.plain)
        .personMenu(person.known ? person.id : nil)
        .accessibilityLabel("\(person.name)'s profile")
        .accessibilityIdentifier("stage-name-\(person.id)")
    }
}

/// A face that changes size smoothly: the stage's avatar, made again at each step of a resize, its
/// ring with it. The ring is outside the face with a clear gap, on the moment they speak and off the
/// moment they stop: never animated (docs/DESIGN.md, Motion).
private struct StageAvatar: View, Animatable {
    let name: String
    let image: String?
    var size: CGFloat
    let talking: Bool

    nonisolated var animatableData: CGFloat {
        get { size }
        set { size = newValue }
    }

    var body: some View {
        // The desktop's ring: 5% of the face away from it (1.5 to 3), 7.5% wide (2 to 4.5).
        let gap = min(max(size * 0.05, 1.5), 3)
        let width = min(max(size * 0.075, 2), 4.5)
        Avatar(name: name, url: image, size: size, pixels: StageLayout.sizes[0] * 3)
            .overlay {
                Circle()
                    .strokeBorder(Theme.accent, lineWidth: width)
                    .padding(-(gap + width))
                    .opacity(talking ? 1 : 0)
                    .animation(nil, value: talking)
            }
    }
}

/// Where each face is, for the volume that opens under it.
struct StageFaceBounds: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }

    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

/// How loud you hear someone (src/components/voice/PersonVolume.tsx): "Volume for tim", and a
/// slider from 0 to 200% with its figure, on the popover surface.
struct StageVolume: View {
    static let width: CGFloat = 224
    static let height: CGFloat = 68

    let name: String
    let volume: Double
    let set: (Double) -> Void

    var body: some View {
        let percent = StageFace.percent(volume)
        VStack(alignment: .leading, spacing: 8) {
            Text("Volume for \(name)")
                .type(.xs)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
                .accessibilityHidden(true)
            HStack(spacing: 12) {
                FluxSlider(value: Binding(get: { Double(percent) }, set: { set($0.rounded() / 100) }), range: 0...200)
                    .accessibilityLabel("Volume for \(name)")
                    .accessibilityValue("\(percent)%")
                    .accessibilityIdentifier("stage-volume-slider")
                Text("\(percent)%")
                    .type(.sm)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textSecondary)
                    .frame(minWidth: 40, alignment: .trailing)
                    .accessibilityHidden(true)
            }
        }
        .padding(12)
        .frame(height: Self.height)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        .shadow(color: .black.opacity(0.45), radius: 12, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-volume")
    }
}

/// The desktop's Slider (src/components/ui/Slider.css): a 4-point track in the text color at 12%,
/// the accent up to the value, a 14-point thumb in the text color. A touch anywhere along it moves
/// the thumb there and drags it, a point at a time; 44 points tall to touch. VoiceOver has
/// it as a slider, the desktop's arrow keys' steps: one point at a time up to 20%, then five.
struct FluxSlider: View {
    @Binding var value: Double
    let range: ClosedRange<Double>

    var body: some View {
        GeometryReader { box in
            let span = range.upperBound - range.lowerBound
            let fraction = span > 0 ? min(max((value - range.lowerBound) / span, 0), 1) : 0
            let travel = max(1, box.size.width - 14)
            let x = 7 + travel * fraction
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.textPrimary.opacity(0.12)).frame(height: 4)
                Capsule().fill(Theme.accent).frame(width: x, height: 4)
                Circle().fill(Theme.textPrimary).frame(width: 14, height: 14).offset(x: x - 7)
            }
            .frame(width: box.size.width, height: box.size.height)
            // 44 points tall to touch, reaching past its 20 above and below.
            .padding(.vertical, 12)
            .contentShape(Rectangle())
            .padding(.vertical, -12)
            .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                let picked = min(max((drag.location.x - 7) / travel, 0), 1)
                value = (range.lowerBound + picked * span).rounded()
            })
        }
        .frame(height: 20)
        .accessibilityRepresentation {
            Slider(value: $value, in: range, step: 1)
        }
        .accessibilityAdjustableAction { direction in
            value = Self.nudge(value, up: direction == .increment, in: range)
        }
    }

    /// src/components/voice/PersonVolume.tsx's nudgeVolume: one at a time up to 20, then to the next
    /// multiple of 5.
    static func nudge(_ value: Double, up: Bool, in range: ClosedRange<Double>) -> Double {
        let percent = value.rounded()
        let next = up ? (percent < 20 ? percent + 1 : (percent / 5).rounded(.down) * 5 + 5)
            : (percent <= 20 ? percent - 1 : (percent / 5).rounded(.up) * 5 - 5)
        return min(max(next, range.lowerBound), range.upperBound)
    }
}

/// A stream on the stage, as the desktop's pinned tile (StreamTile.tsx): the picture on the
/// tile's ground with Live and whose screen it is over its top left, at the picture's own shape (a
/// phone held upright has the height to spare) and in the middle of its space. A tap shows it full
/// screen, as theatre mode does on the desktop.
struct StageStreamFrame<Video: View>: View {
    let name: String
    /// Width over height; 16:9 until the stream says.
    let aspect: CGFloat
    /// What the stream is doing, when it isn't simply playing.
    let notice: String?
    var starting = false
    let open: () -> Void
    @ViewBuilder let video: () -> Video

    var body: some View {
        GeometryReader { box in
            let width = max(0, min(box.size.width, box.size.height * aspect))
            ZStack {
                Theme.bgSecondary
                video()
                if let notice {
                    VStack(spacing: 10) {
                        if starting { ProgressView().tint(Theme.textMuted) }
                        Text(notice).type(.sm).foregroundStyle(Theme.textSecondary).multilineTextAlignment(.center)
                    }
                    .padding(16)
                    .transition(.modal)
                }
            }
            .frame(width: width, height: width / aspect)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
            .overlay(alignment: .topLeading) {
                HStack(spacing: 6) {
                    LiveBadge()
                    Text(name).type(.xs, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                }
                .padding(.horizontal, 8)
                .frame(minHeight: 28)
                .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgPrimary.opacity(0.86)))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.textPrimary.opacity(0.08)))
                .padding(8)
            }
            .contentShape(RoundedRectangle(cornerRadius: Theme.radius))
            .onTapGesture(perform: open)
            .position(x: box.size.width / 2, y: box.size.height / 2)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(name)'s screen")
            .accessibilityValue(notice ?? "Playing")
            .accessibilityHint("Shows it full screen")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("stage-stream")
        }
    }
}

extension View {
    /// A long press on someone on the stage: their menu, their card over it (People's
    /// `personActions`); nothing for anyone the app doesn't know.
    @ViewBuilder func personMenu(_ userId: String?) -> some View {
        if let userId { personActions(userId) } else { self }
    }
}
