import FluxProtocol
import Foundation

/// The soundboard as the desktop lays it out (src/components/music/SoundboardPanel.tsx,
/// `groupSounds`): favorites, then your own sounds, then everyone else's by who added them; each
/// by name.
public struct SoundboardGroup: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let sounds: [SoundboardSound]
}

public enum SoundboardGroups {
    /// `names`: what this server calls each creator (their nickname there), by user id.
    public static func group(_ sounds: [SoundboardSound], myUsername: String?, names: [String: String]) -> [SoundboardGroup] {
        let sorted = sounds.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
        var byCreator: [String: [SoundboardSound]] = [:]
        var creators: [String] = []
        for sound in sorted where sound.creatorUsername != myUsername {
            if byCreator[sound.creatorUsername] == nil { creators.append(sound.creatorUsername) }
            byCreator[sound.creatorUsername, default: []].append(sound)
        }
        var groups: [SoundboardGroup] = []
        let favorites = sorted.filter(\.favorited)
        if !favorites.isEmpty { groups.append(SoundboardGroup(id: "favorites", label: "Favorites", sounds: favorites)) }
        if let myUsername {
            let own = sorted.filter { $0.creatorUsername == myUsername }
            if !own.isEmpty { groups.append(SoundboardGroup(id: "own", label: "Added by you", sounds: own)) }
        }
        let others = creators.map { username -> (String, String, [SoundboardSound]) in
            let group = byCreator[username]!
            return (username, names[group[0].createdBy] ?? username, group)
        }
        for (username, name, group) in others.sorted(by: { $0.1.localizedCompare($1.1) == .orderedAscending }) {
            groups.append(SoundboardGroup(id: "by-\(username)", label: "Added by \(name)", sounds: group))
        }
        return groups
    }
}
