#if DEBUG
import SwiftUI
import UIKit

/// The call's stage with people made up, for looking at it and for its tests, as the desktop's
/// render harness does: `-FluxStage <count>[,stream|stream2][,states][,music]` opens the room's
/// sheet on its Voice tab over the real app, with `count` people of the desktop's fixtures (tim and
/// casey talking, maya and devon muted, sam deafened). With `stream`, jordan shares on the stage;
/// `stream2`, sam too. `states` is the desktop's states picture: you muted, tim at 35%, riley
/// connecting, maya muted by a moderator. `music` puts the desktop's track under the stage, as the
/// room's strip lays it out. `-FluxStageScreen <path>` is the picture the stream shows, and
/// `-FluxStageControls YES` puts the controls the tests press in the sheet's header
/// (StageFixtureControls).
@MainActor
@Observable
final class StageFixture {
    static var current: StageFixture?

    static let names = ["noah", "tim", "maya", "jordan", "sam", "riley", "alex", "casey", "devon", "morgan", "quinn", "parker",
                        "reese", "skyler"]

    var people: [StagePerson]
    /// Who shares their screen.
    var sharing: Set<String> = []
    var staged: String?
    var volumes: [String: Double] = [:]
    let roomName = "Lounge"
    let screen: UIImage?
    let controls: Bool
    let music: Bool
    private var joined: Int

    static func fromLaunchArguments() -> StageFixture? {
        guard let spec = UserDefaults.standard.string(forKey: "FluxStage") else { return nil }
        let parts = spec.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
        let count = min(max(Int(parts.first ?? "") ?? 3, 0), names.count)
        let screen = UserDefaults.standard.string(forKey: "FluxStageScreen").flatMap { UIImage(contentsOfFile: $0) }
        return StageFixture(count: count, stream: parts.contains("stream") || parts.contains("stream2"), two: parts.contains("stream2"),
                            states: parts.contains("states"), music: parts.contains("music"), screen: screen,
                            controls: UserDefaults.standard.bool(forKey: "FluxStageControls"))
    }

    init(count: Int, stream: Bool, two: Bool = false, states: Bool, music: Bool, screen: UIImage?, controls: Bool) {
        self.screen = screen
        self.controls = controls
        self.music = music
        joined = count
        people = (0..<count).map { Self.person($0) }
        if stream, count > 3 { sharing = ["u-jordan"] }
        if two, count > 4 { sharing = ["u-jordan", "u-sam"] }
        if states {
            // The desktop's states picture: noah, tim, maya, jordan and riley, still connecting.
            people = ["noah", "tim", "maya", "jordan", "riley"].prefix(max(1, count)).compactMap { name in
                Self.names.firstIndex(of: name).map { Self.person($0) }
            }
            for index in people.indices {
                switch people[index].name {
                case "noah": people[index].muted = true
                case "tim": people[index].talking = false
                case "maya": people[index].moderated = true
                case "riley": people[index].connecting = true
                default: break
                }
            }
            volumes["u-tim"] = 0.35
        }
    }

    /// The `index`th of the desktop's fixture people, in the states the desktop's renders use.
    static func person(_ index: Int) -> StagePerson {
        let name = names[index % names.count]
        return StagePerson(id: "u-\(name)", name: name, image: nil, isSelf: index == 0,
                           talking: ["tim", "casey"].contains(name), muted: ["maya", "devon", "sam"].contains(name),
                           deafened: name == "sam", known: false)
    }

    /// The stage's people as the Voice tab shows them.
    var shown: [StagePerson] {
        people.map { person in
            var person = person
            person.streaming = sharing.contains(person.id)
            person.volume = person.isSelf || person.connecting ? nil : volumes[person.id] ?? 1
            return person
        }
    }

    var stageStream: String? {
        if let staged, sharing.contains(staged) { return staged }
        return people.first { sharing.contains($0.id) }?.id
    }

    func join() {
        people.append(Self.person(joined))
        joined += 1
    }

    func leave() {
        // The one before the last: the faces after them close the gap.
        guard people.count > 1 else { return }
        people.remove(at: people.count - 2)
    }

    func toggleStream() {
        if sharing.isEmpty, let sharer = people.first(where: { $0.name == "jordan" }) ?? people.last {
            sharing = [sharer.id]
        } else {
            sharing = []
        }
    }

    func toggleTalking() {
        guard let index = people.indices.last else { return }
        people[index].talking.toggle()
    }
}

/// The Voice tab on the fixture's people.
struct FixtureStage: View {
    let fixture: StageFixture
    let actions: StageActions
    @Binding var person: String?

    var body: some View {
        let staged = fixture.stageStream
        wire()
        return VStack(spacing: 0) {
            stage(staged)
            if fixture.music { FixtureMusic().stageStrip() }
        }
    }

    private func stage(_ staged: String?) -> some View {
        VoiceStage(people: fixture.shown, streamId: staged, actions: actions) {
            if let staged {
                let name = fixture.people.first { $0.id == staged }?.name ?? ""
                StageStreamFrame(name: name, aspect: fixture.screen.map { $0.size.width / max(1, $0.size.height) } ?? 16 / 9,
                                 notice: nil, open: {}) {
                    if let screen = fixture.screen {
                        Image(uiImage: screen).resizable().scaledToFit()
                    } else {
                        FixtureScreen()
                    }
                }
            }
        }
    }

    private func wire() {
        let fixture = fixture
        actions.setVolume = { id, volume in fixture.volumes[id] = volume }
        actions.profile = { [$person] id in $person.wrappedValue = id }
        actions.watch = { id in withAnimation(Motion.move) { fixture.staged = id } }
    }
}

/// Four controls the tests press (`-FluxStageControls YES`), all but unseen, in the room sheet's
/// header: someone joins, someone leaves, the stream starts or stops, someone starts or stops
/// talking.
struct StageFixtureControls: View {
    let fixture: StageFixture

    var body: some View {
        HStack(spacing: 0) {
            control("fixture-join") { fixture.join() }
            control("fixture-leave") { fixture.leave() }
            control("fixture-stream") { fixture.toggleStream() }
            control("fixture-talk") { fixture.toggleTalking() }
        }
    }

    private func control(_ id: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Theme.bgPrimary.opacity(0.05).frame(width: 36, height: 44).contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .accessibilityLabel(id)
            .accessibilityIdentifier(id)
    }
}

/// The desktop's fixture track as the room's strip shows one (NowPlayingStrip): the cover, its
/// title, artist and who added it, Pause and Skip.
private struct FixtureMusic: View {
    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Color(hex: 0xD9CBB0))
                    .overlay(Circle().fill(Color(hex: 0xC4552F)).frame(width: 14, height: 14).offset(y: 3))
                    .overlay(alignment: .bottom) { Rectangle().fill(Color(hex: 0x2F4A4A)).frame(height: 12) }
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                    .frame(width: 36, height: 36)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Harbour Lights").font(Inter.font(13, .semibold)).foregroundStyle(Theme.textPrimary).lineLimit(1)
                    Text("Marlow Fen").font(Inter.font(12)).foregroundStyle(Theme.textSecondary).lineLimit(1)
                    Text("Added by tim").font(Inter.font(11)).foregroundStyle(Theme.textMuted).lineLimit(1)
                }
                Spacer(minLength: 4)
            }
            IconView(icon: .pause, size: 18).foregroundStyle(Theme.textSecondary).frame(width: 40, height: 40)
            IconView(icon: .skip, size: 18).foregroundStyle(Theme.textSecondary).frame(width: 40, height: 40)
        }
        .accessibilityIdentifier("fixture-music")
    }
}

/// A shared screen to show when none was given: a code editor, drawn.
private struct FixtureScreen: View {
    var body: some View {
        Canvas { context, size in
            context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Color(hex: 0x1E1F24)))
            context.fill(Path(CGRect(x: 0, y: 0, width: size.width * 0.18, height: size.height)), with: .color(Color(hex: 0x17181C)))
            let colors: [Color] = [Color(hex: 0x7DD3FC), Color(hex: 0xC4B5FD), Color(hex: 0x86EFAC), Color(hex: 0xA3A6AD), Color(hex: 0xFCA5A5)]
            let line = max(3, size.height / 34)
            for row in 0..<28 {
                let y = line * 1.2 * CGFloat(row) + line
                guard y < size.height - line else { break }
                let indent = CGFloat([0, 1, 2, 2, 1, 3, 2, 0][row % 8]) * size.width * 0.03
                var x = size.width * 0.21 + indent
                for word in 0..<(2 + row % 4) {
                    let width = size.width * CGFloat([0.06, 0.1, 0.04, 0.13, 0.08][(row + word) % 5])
                    context.fill(Path(roundedRect: CGRect(x: x, y: y, width: width, height: line * 0.55), cornerRadius: 1),
                                 with: .color(colors[(row * 3 + word) % colors.count].opacity(0.8)))
                    x += width + size.width * 0.015
                }
            }
        }
    }
}
#endif
