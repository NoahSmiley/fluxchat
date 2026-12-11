import FluxCall
import SwiftUI

/// Someone on the call's stage, as plain values: made fresh from the call on the main actor, and
/// handed to each face's own init (SwiftUI may make a list's items on its render thread while
/// something animates, ChannelList.swift).
struct StagePerson: Identifiable, Equatable {
    let id: String
    let name: String
    let image: String?
    var isSelf = false
    var talking = false
    var muted = false
    var deafened = false
    /// The mute or deafen is a moderator's.
    var moderated = false
    /// Announced by the gateway, not in the call's room yet.
    var connecting = false
    /// Sharing their screen.
    var streaming = false
    /// How loud this phone plays them, 0 to 2; nil where there is none: yourself, someone still
    /// connecting, a room you aren't in.
    var volume: Double?
    /// A member this app knows: a long press offers their menu.
    var known = true

    /// "Muted", "Deafened", "Muted by a moderator": what the face's mark says, if anything.
    var said: String? {
        let state = deafened ? "Deafened" : muted ? "Muted" : nil
        guard let state else { return nil }
        return moderated ? "\(state) by a moderator" : state
    }
}

/// What the stage's faces do when touched, as the stage's owner says. One per stage, kept across
/// renders, so a face whose person didn't change compares equal and isn't made again.
@MainActor
final class StageActions {
    var setVolume: (String, Double) -> Void = { _, _ in }
    var profile: (String) -> Void = { _ in }
    /// Their stream on the stage (their screen mark).
    var watch: (String) -> Void = { _ in }
}

/// The call's stage (src/components/voice/VoiceStage.tsx): everyone's face on the ground with
/// their name under it, no cards, sized to the headcount and centered (StageLayout), so 1 to 12
/// people fit the smallest iPhone; past that a drag slides them up and down, the stage's foot
/// faded. While someone streams the stream takes the stage and the faces become a strip of 40-point
/// faces under it, sliding sideways past what fits, its end faded.
///
/// Each face is a StageFace. A tap on someone's face opens how loud you hear them under their name
/// (a volume other than 100% stays beside the name); a tap on a name opens their card, as a tap on
/// your own face or on someone still connecting does; a long press, their menu with their card.
///
/// Everything here moves as it changes, on the desktop's numbers (callMotion.tsx): someone joining
/// rises 12 into their place from 0.6 of their size as the others slide over (200 ms), someone
/// leaving sinks and shrinks out where they were as the rest close the gap (140 ms), faces resize
/// and move on the large move (240 ms), and a stream slides down onto the stage from 24 above as
/// the faces travel down into the strip, and back up as they travel back. What the stage opens with
/// lands as it is.
struct VoiceStage<Stream: View>: View {
    let people: [StagePerson]
    /// Whose stream is on the stage, if any.
    let streamId: String?
    let actions: StageActions
    /// The ground the stage sits on: the marks are cut out of it.
    var ground: Color = Theme.bgPrimary
    @ViewBuilder let stream: () -> Stream
    @State private var volumeFor: String?
    /// How far the faces are slid along, past what fits (a strip sideways, a crowded stage down).
    @State private var slid: CGFloat = 0
    @GestureState private var sliding: CGFloat = 0

    var body: some View {
        GeometryReader { box in
            let layout = StageGeometry(count: people.count, strip: streamId != nil, width: box.size.width, height: box.size.height)
            let ids = people.map(\.id)
            // One layer of faces over the whole stage, whether they are its rows or the strip under a
            // stream, so they travel between the two; the stream sits behind them, above the strip.
            ZStack(alignment: .topLeading) {
                if streamId != nil {
                    stream()
                        .padding(.horizontal, StageGeometry.edge)
                        .padding(.top, StageGeometry.edge)
                        .frame(width: box.size.width, height: layout.streamHeight)
                        // Down onto the stage from 24 above, growing from 0.98; back up as it stops.
                        .transition(MotionSlide(y: -Motion.travel(24), scale: Motion.reduced ? 1 : Motion.modalScale, anchor: .top)
                            .moving(Motion.enter, Motion.exit))
                }
                faces(layout, box: box.size)
            }
            .frame(width: box.size.width, height: box.size.height, alignment: .topLeading)
            .animation(Motion.move, value: StageKey(ids: ids, stream: streamId, width: box.size.width, height: box.size.height))
            .overlayPreferenceValue(StageFaceBounds.self) { anchors in
                volumeCard(anchors, box: box)
            }
            .onChange(of: ids) { _, now in
                if let open = volumeFor, people.first(where: { $0.id == open })?.volume == nil || !now.contains(open) { volumeFor = nil }
            }
            // A stream coming or going starts the faces from the first again.
            .onChange(of: streamId == nil) { slid = 0 }
        }
    }

    // MARK: The faces

    private func faces(_ layout: StageGeometry, box: CGSize) -> some View {
        let items = people.enumerated().map { index, person in
            StageFace.Item(person: person, place: layout.places[index], strip: layout.strip, content: layout.content,
                           ground: ground, watching: person.id == streamId, volumeOpen: volumeFor == person.id, actions: actions,
                           tapFace: { id in
                               withAnimation(Motion.enterSmall) { volumeFor = volumeFor == id ? nil : id }
                           })
        }
        // Past what fits, the faces slide: the strip sideways, a crowded stage down.
        let room = max(0, layout.strip ? layout.content.width - box.width : layout.content.height - box.height)
        let along = min(0, max(-room, slid + sliding))
        let more = layout.overflows && along > -room + 1
        return ZStack(alignment: .topLeading) {
            if layout.overflows {
                // Where a drag slides them: the strip's band, or the whole stage.
                Color.clear
                    .contentShape(Rectangle())
                    .frame(width: layout.content.width, height: layout.strip ? StageGeometry.band : layout.content.height)
                    .offset(y: layout.strip ? box.height - StageGeometry.band : 0)
                    .accessibilityHidden(true)
            }
            // Each face is made by its own init from plain values, not a closure of this body
            // (ChannelList.swift).
            ForEach(items, content: StageFace.init)
        }
        .frame(width: layout.content.width, height: layout.content.height, alignment: .topLeading)
        .offset(x: layout.strip ? along : 0, y: layout.strip ? 0 : along)
        .frame(width: box.width, height: box.height, alignment: .topLeading)
        .clipped()
        .simultaneousGesture(slide(layout, room: room), including: layout.overflows ? .all : .subviews)
        // More past the end: the end fades, so the rest reads as there to slide to. Only the end
        // edge, as the desktop's.
        .mask {
            if more {
                fade(strip: layout.strip, box: box)
            } else {
                Rectangle()
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("People in the call")
        .accessibilityIdentifier(layout.strip ? "stage-strip" : "stage-faces")
    }

    /// A drag along what overflows, carrying on as a flick does and stopping at either end.
    private func slide(_ layout: StageGeometry, room: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10)
            .updating($sliding) { drag, state, _ in
                state = layout.strip ? drag.translation.width : drag.translation.height
            }
            .onEnded { drag in
                let moved = layout.strip ? drag.translation.width : drag.translation.height
                let flung = layout.strip ? drag.predictedEndTranslation.width : drag.predictedEndTranslation.height
                slid = min(0, max(-room, slid + moved))
                let landing = min(0, max(-room, slid + flung - moved))
                withAnimation(Motion.push) { slid = landing }
            }
    }

    /// Opaque but for the end: the strip's last 48 points, or the stage's last 32.
    @ViewBuilder
    private func fade(strip: Bool, box: CGSize) -> some View {
        let ending = LinearGradient(colors: [.black, .clear], startPoint: strip ? .leading : .top, endPoint: strip ? .trailing : .bottom)
        if strip {
            VStack(spacing: 0) {
                Color.black.frame(height: max(0, box.height - StageGeometry.band))
                HStack(spacing: 0) {
                    Color.black
                    ending.frame(width: 48)
                }
                .frame(height: StageGeometry.band)
            }
        } else {
            VStack(spacing: 0) {
                Color.black
                ending.frame(height: 32)
            }
        }
    }

    // MARK: Someone's volume

    /// How loud you hear someone, under their name (above it in the strip, at the stage's foot), on
    /// the popover surface; a tap anywhere else closes it.
    @ViewBuilder
    private func volumeCard(_ anchors: [String: Anchor<CGRect>], box: GeometryProxy) -> some View {
        if let id = volumeFor, let person = people.first(where: { $0.id == id }), let volume = person.volume, let anchor = anchors[id] {
            let face = box[anchor]
            let width = min(StageVolume.width, box.size.width - 2 * StageGeometry.edge)
            let below = face.maxY + 8 + StageVolume.height <= box.size.height
            let x = min(max(face.midX, StageGeometry.edge + width / 2), box.size.width - StageGeometry.edge - width / 2)
            let y = below ? face.maxY + 8 + StageVolume.height / 2 : face.minY - 8 - StageVolume.height / 2
            ZStack(alignment: .topLeading) {
                // Out of sight and out of VoiceOver's way: only a tap outside the card, to close it.
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { withAnimation(Motion.exitSmall) { volumeFor = nil } }
                    .accessibilityHidden(true)
                StageVolume(name: person.name, volume: volume) { actions.setVolume(id, $0) }
                    .frame(width: width)
                    .position(x: x, y: y)
                    .transition(.menu(below ? .top : .bottom))
                    .accessibilityAction(.escape) { withAnimation(Motion.exitSmall) { volumeFor = nil } }
            }
        }
    }
}

/// What, when it changes, moves the stage: who is on it and in what order, whose stream, its size.
private struct StageKey: Equatable {
    let ids: [String]
    let stream: String?
    let width: CGFloat
    let height: CGFloat
}

/// Where each face sits, in the stage's own points: StageLayout's rows on the stage, or the strip.
struct StageGeometry {
    struct Place: Equatable {
        /// The column's top left.
        let x: CGFloat
        let y: CGFloat
        let size: CGFloat
        let column: CGFloat
    }

    /// The stage's padding on a phone (the desktop's is 24: a phone's width keeps three columns
    /// of 96 across only inside 16).
    static let edge: CGFloat = 16
    /// Between the stream and the strip, and under the strip (the desktop's 4 and 8).
    static let streamGap: CGFloat = 4
    static let streamFoot: CGFloat = 8
    /// The strip's padding: room above for a speaking ring, the desktop's 8, 16 and 4.
    static let stripTop: CGFloat = 8
    static let stripBottom: CGFloat = 4
    /// The strip, 72 tall (its padding, a 40 face, its name 4 under it on a 16 line), and the stage's
    /// foot under it: where a drag slides it.
    static let stripHeight: CGFloat = stripTop + StageLayout.stripFace + StageLayout.stripNameGap + StageLayout.stripNameLine + stripBottom
    static let band: CGFloat = stripHeight + streamFoot

    let strip: Bool
    /// Where each face is, in the faces' box (the stage's own points, before any slide).
    let places: [Place]
    /// The faces' box: the stage, or wider or taller where they don't fit it.
    let content: CGSize
    /// More than the stage shows: they slide.
    let overflows: Bool
    /// The stream's space above the strip, padding included.
    let streamHeight: CGFloat

    init(count: Int, strip: Bool, width: CGFloat, height: CGFloat) {
        self.strip = strip
        let edge = Self.edge
        streamHeight = max(0, height - Self.band - Self.streamGap)
        if strip {
            let inner = max(0, Double(width - 2 * edge))
            let column = StageLayout.stripColumn(count: count, width: inner)
            let row = Double(count) * column + Double(max(0, count - 1)) * StageLayout.stripGap
            let left = row <= inner ? Double(edge) + (inner - row) / 2 : Double(edge)
            let top = height - Self.band + Self.stripTop
            places = (0..<count).map { index in
                Place(x: CGFloat(left + Double(index) * (column + StageLayout.stripGap)), y: top,
                      size: StageLayout.stripFace, column: CGFloat(column))
            }
            content = CGSize(width: max(width, CGFloat(row) + 2 * edge), height: height)
            overflows = row > inner + 0.5
        } else {
            let innerWidth = max(0, Double(width - 2 * edge))
            let innerHeight = max(0, Double(height - 2 * edge))
            let fit = StageLayout.fit(count: count, width: innerWidth, height: innerHeight)
            let (points, block) = StageLayout.places(count: count, fit: fit, width: innerWidth, height: innerHeight)
            places = points.map { Place(x: CGFloat($0.x) + edge, y: CGFloat($0.y) + edge, size: CGFloat(fit.size), column: CGFloat(fit.column)) }
            content = CGSize(width: width, height: max(height, CGFloat(block) + 2 * edge))
            overflows = block > innerHeight + 0.5
        }
    }
}
