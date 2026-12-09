import Foundation

/// Who is who in a call's screen room (docs/STREAMING.md, "Rooms and identities"), as the desktop's
/// src/stores/voice/stream-identity.ts and codec-choice.ts read it.
///
/// - `<userId>`: the member's desktop webview, watching (a browser share, from older clients,
///   came from it); and the phone, which only watches.
/// - `<userId>-stream`: the desktop app's native stream publisher. It publishes and never watches.
/// - `<userId>-viewer`: a screen share pop-out window. It watches and never publishes.
///
/// All three are the member `<userId>`: frames from `<userId>-stream` decrypt with that member's
/// `screen` key (docs/E2EE.md, "Native stream").
public enum ScreenIdentity {
    static let streamSuffix = "-stream"
    static let viewerSuffix = "-viewer"

    /// The native stream publisher's identity for a member.
    public static func stream(_ userId: String) -> String { userId + streamSuffix }

    /// A native stream publisher (which subscribes to nothing).
    public static func isStream(_ identity: String) -> Bool {
        identity.hasSuffix(streamSuffix) && identity.count > streamSuffix.count
    }

    /// The member behind a screen room identity.
    public static func member(of identity: String) -> String {
        for suffix in [streamSuffix, viewerSuffix] where identity.hasSuffix(suffix) && identity.count > suffix.count {
            return String(identity.dropLast(suffix.count))
        }
        return identity
    }

    /// The screen room identities whose frames a member's `screen` key decrypts.
    public static func keyIdentities(_ memberId: String) -> [String] {
        [memberId, stream(memberId)]
    }

    /// The participant attribute listing the members whose streams a client watches at full size
    /// (src/stores/voice/watching.ts): "<userId>,<userId>", sorted, empty for none.
    public static let watchingAttribute = "flux.watching"

    /// The participant attribute listing a client's hardware video decoders, best first
    /// (src/stores/voice/codec-choice.ts): "hevc,h264". A member without it is sent H.264.
    public static let decodeAttribute = "flux.decode"

    public static func formatWatching(_ members: some Sequence<String>) -> String {
        Set(members).sorted().joined(separator: ",")
    }

    public static func parseWatching(_ value: String?) -> Set<String> {
        Set((value ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
    }

    /// The desktop's order for codecs: AV1, HEVC, H.264.
    public static let codecPreference = ["av1", "hevc", "h264"]

    public static func formatDecoders(_ codecs: [String]) -> String {
        codecPreference.filter(codecs.contains).joined(separator: ",")
    }
}
