import FluxProtocol

public struct ChannelRow: Identifiable, Equatable, Sendable {
    public let channel: Channel
    /// How many categories it sits in.
    public let depth: Int

    public var id: String { channel.id }
}

/// The text channels and their categories as the desktop's sidebar lists them
/// (src/lib/channel-tree.ts): within a parent, channels before categories, each by position.
/// Voice channels and rooms are listed apart.
public enum ChannelTree {
    public static func rows(_ channels: [Channel]) -> [ChannelRow] {
        let listed = channels.filter { !$0.isRoom && $0.type != .voice }
        var byParent: [String?: [Channel]] = [:]
        // The server's order breaks ties of position (it sorts by position, then age).
        let order = Dictionary(listed.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
        for channel in listed {
            // A parent that isn't listed (deleted, or not a category) leaves its channel at the top.
            let parent = channel.parentId.flatMap { id in listed.contains { $0.id == id && $0.type == .category } ? id : nil }
            byParent[parent, default: []].append(channel)
        }
        var rows: [ChannelRow] = []
        func walk(_ parent: String?, depth: Int) {
            let siblings = (byParent[parent] ?? []).sorted {
                ($0.position, order[$0.id] ?? 0) < ($1.position, order[$1.id] ?? 0)
            }
            for channel in siblings.filter({ $0.type != .category }) + siblings.filter({ $0.type == .category }) {
                rows.append(ChannelRow(channel: channel, depth: depth))
                if channel.type == .category { walk(channel.id, depth: depth + 1) }
            }
        }
        walk(nil, depth: 0)
        return rows
    }
}
