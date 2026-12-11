import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

/// The community's soundboard in a call, as the desktop's Sounds tab (SoundboardPanel.tsx): a tap
/// plays a sound for everyone in the room; a long press previews it for you alone or makes it a
/// favorite. Your volume for every sound sits on top. Adding and editing sounds is the desktop's.
struct SoundsTab: View {
    @ObservedObject var sounds: SoundboardController
    @Environment(ChatStore.self) private var chat

    var body: some View {
        Group {
            if sounds.loading {
                DelayedSpinner().padding(.top, 48).frame(maxWidth: .infinity)
            } else if sounds.sounds.isEmpty {
                // As the desktop: a list that didn't load is an empty one.
                RoomEmpty(title: "No sounds yet", text: "Admins add sounds in Server settings, under Soundboard.")
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        toolbar
                        ForEach(sounds.groups) { group in
                            SectionLabel(title: group.label).padding(.top, 10)
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 8)], spacing: 8) {
                                ForEach(group.sounds) { sound in SoundButton(sounds: sounds, sound: sound, group: group.id) }
                            }
                            .padding(.horizontal, 16)
                        }
                    }
                    .padding(.bottom, 24)
                }
                .refreshable { await sounds.load() }
            }
        }
        .task { await sounds.load() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sounds-tab")
    }

    private var toolbar: some View {
        HStack(spacing: 8) {
            Text("Plays for everyone in the room").type(.sm).foregroundStyle(Theme.textMuted)
            Spacer(minLength: 8)
            Button { sounds.masterVolume = sounds.masterVolume == 0 ? 1 : 0 } label: {
                IconView(icon: sounds.masterVolume == 0 ? .volumeOff : .voice, size: 18)
            }
            .buttonStyle(IconButtonStyle(size: 40))
            .accessibilityLabel(sounds.masterVolume == 0 ? "Unmute sounds" : "Mute sounds")
            Slider(value: $sounds.masterVolume, in: 0...1)
                .tint(Theme.accent)
                .frame(width: 110)
                .accessibilityLabel("Soundboard volume")
                .accessibilityValue("\(Int(sounds.masterVolume * 100))%")
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
    }
}

/// A sound: its emoji (or a waveform) over its name; a tap plays it for the room.
private struct SoundButton: View {
    @ObservedObject var sounds: SoundboardController
    let sound: SoundboardSound
    let group: String

    var body: some View {
        Button { sounds.play(sound) } label: {
            VStack(spacing: 6) {
                Group {
                    if let emoji = sound.emoji, !emoji.isEmpty, !emoji.hasPrefix(":") {
                        Text(emoji).font(.system(size: 24))
                    } else {
                        IconView(icon: .inRoom, size: 22).foregroundStyle(Theme.textSecondary)
                    }
                }
                .frame(height: 28)
                Text(sound.name)
                    .type(.sm, .medium)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, minHeight: 72)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.modifierHover))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
            .overlay(alignment: .topTrailing) {
                if sound.favorited {
                    IconView(icon: .star, size: 12).foregroundStyle(Theme.statusIdle).padding(6)
                        .transition(.pop)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radius))
        .contextMenu {
            Button { sounds.preview(sound) } label: { Label("Preview for you", image: Icon.headphones.rawValue) }
            Button { sounds.toggleFavorite(sound) } label: {
                Label(sound.favorited ? "Remove from favorites" : "Add to favorites", image: Icon.star.rawValue)
            }
        }
        .accessibilityLabel("Play \(sound.name) for everyone")
        .accessibilityIdentifier("sound-\(group)-\(sound.name)")
    }
}
