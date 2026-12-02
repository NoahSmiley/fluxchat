import SwiftUI

/// The floating bar shown while in a voice channel and looking at something else: tap it to go
/// back to the channel, or mute, deafen and hang up from here.
struct VoiceBar: View {
    @Environment(VoiceState.self) private var voiceState

    let onTap: () -> Void

    private let barColor = Color(red: 0.12, green: 0.16, blue: 0.12)
    private let green = Color(red: 0.3, green: 0.75, blue: 0.4)
    private let red = Color(red: 0.85, green: 0.3, blue: 0.3)

    var body: some View {
        if voiceState.isConnected {
            HStack(spacing: 12) {
                Button(action: onTap) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(green)
                            .frame(width: 8, height: 8)
                            .shadow(color: green.opacity(0.6), radius: 4)

                        VStack(alignment: .leading, spacing: 1) {
                            Text("Voice Connected")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(green)
                            if let name = voiceState.currentChannelName {
                                Text(name)
                                    .font(.system(size: 11))
                                    .foregroundStyle(.gray)
                                    .lineLimit(1)
                            }
                        }
                    }
                }
                .buttonStyle(.plain)

                Spacer()

                toggle(icon: voiceState.isMuted ? "mic.slash.fill" : "mic.fill", size: 16, isOn: voiceState.isMuted) {
                    voiceState.toggleMute()
                }
                toggle(icon: voiceState.isDeafened ? "speaker.slash.fill" : "speaker.wave.2.fill", size: 14, isOn: voiceState.isDeafened) {
                    voiceState.toggleDeafen()
                }

                Button {
                    Task { await voiceState.leaveVoice() }
                } label: {
                    Image(systemName: "phone.down.fill")
                        .font(.system(size: 14))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(red)
                        .clipShape(Circle())
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(barColor)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .shadow(color: .black.opacity(0.4), radius: 8, y: 4)
            .padding(.horizontal, 12)
            .padding(.bottom, 4)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .animation(.spring(duration: 0.3), value: voiceState.isConnected)
        }
    }

    private func toggle(icon: String, size: CGFloat, isOn: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: size))
                .foregroundStyle(isOn ? red : .white)
                .frame(width: 36, height: 36)
                .background(isOn ? red.opacity(0.2) : Color.white.opacity(0.1))
                .clipShape(Circle())
        }
    }
}
