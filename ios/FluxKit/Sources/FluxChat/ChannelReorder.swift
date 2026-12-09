import FluxProtocol

/// New places for channels and categories, as the desktop's drag in the sidebar makes them
/// (src/lib/channel-tree.ts, computeReorder): within a parent, channels come before categories,
/// each numbered from 0. On the phone the list is the sidebar's, flat (`ChannelTree.rows`), and a
/// row is dragged by its handle:
///
/// - a channel goes under the nearest category above where it lands (none: the top), in the
///   place it was dropped among that category's channels;
/// - a category keeps its parent and takes its place among the categories beside it, its own
///   channels moving with it. Moving one into another category is its settings' "Category".
///
/// Voice channels and rooms aren't in the list and keep their places.
public enum ChannelReorder {
    /// Categories nest at most this deep, as the server lets them be made.
    public static let maxCategoryDepth = 3

    /// A drag of the row at `from` to before the row at `to` of `ChannelTree.rows(channels)`, as a
    /// list's move reports it (`to` counts the row itself, so dropping it one lower is `from + 2`).
    /// Empty when nothing moves.
    public static func move(_ channels: [Channel], from: Int, to: Int) -> [ReorderItem] {
        let rows = ChannelTree.rows(channels).map(\.channel)
        guard rows.indices.contains(from), (0...rows.count).contains(to), to != from, to != from + 1 else { return [] }
        let moved = rows[from]
        var order = rows
        order.remove(at: from)
        order.insert(moved, at: to > from ? to - 1 : to)
        let listed = rows
        let oldParent = parent(of: moved, in: listed)

        if moved.type == .category {
            // Among the categories beside it, by where their rows now stand.
            let categories = order.filter { $0.type == .category && parent(of: $0, in: listed) == oldParent }
            let items = numbered(channelsIn(oldParent, listed) + categories, parent: oldParent)
            return changed(items, from: listed)
        }

        let at = order.firstIndex { $0.id == moved.id }!
        let newParent = order[..<at].last { $0.type == .category }?.id
        // Its new neighbours, in the order the list now shows them.
        let channelsThere = order.filter { channel in
            channel.type != .category && (channel.id == moved.id ? newParent : parent(of: channel, in: listed)) == newParent
        }
        var items = numbered(channelsThere + categoriesIn(newParent, listed), parent: newParent)
        if oldParent != newParent {
            items += numbered(siblings(in: oldParent, listed, without: moved.id), parent: oldParent)
        }
        return changed(items, from: listed)
    }

    /// A channel or category moved into `parentId` (nil: the top), after what is there.
    public static func reparent(_ channels: [Channel], id: String, to parentId: String?) -> [ReorderItem] {
        let listed = ChannelTree.rows(channels).map(\.channel)
        guard let moved = listed.first(where: { $0.id == id }),
              parentChoices(for: moved, in: channels).contains(where: { $0?.id == parentId }) else { return [] }
        let oldParent = parent(of: moved, in: listed)
        guard oldParent != parentId else { return [] }
        let there = moved.type == .category
            ? channelsIn(parentId, listed) + categoriesIn(parentId, listed) + [moved]
            : channelsIn(parentId, listed) + [moved] + categoriesIn(parentId, listed)
        let items = numbered(there, parent: parentId) + numbered(siblings(in: oldParent, listed, without: id), parent: oldParent)
        return changed(items, from: listed)
    }

    /// Where a channel or category can be moved: the top (nil) and the categories it can go
    /// into. A category never goes into itself or what is inside it, nor so deep its own
    /// categories would pass the limit.
    public static func parentChoices(for channel: Channel, in channels: [Channel]) -> [Channel?] {
        let listed = ChannelTree.rows(channels).map(\.channel)
        let categories = listed.filter { $0.type == .category }
        guard channel.type == .category else { return [nil] + categories }
        let inside = descendants(of: channel.id, in: listed)
        let height = categoryHeight(channel.id, in: listed)
        return [nil] + categories.filter { candidate in
            candidate.id != channel.id && !inside.contains(candidate.id)
                && depth(under: candidate.id, in: listed) + height <= maxCategoryDepth
        }
    }

    /// Whether a new category may be made under `parentId` (desktop: CreateChannelModal).
    public static func canCreateCategory(under parentId: String?, in channels: [Channel]) -> Bool {
        depth(under: parentId, in: ChannelTree.rows(channels).map(\.channel)) < maxCategoryDepth
    }

    /// The channels with the new places, as the server will keep them.
    public static func apply(_ items: [ReorderItem], to channels: [Channel]) -> [Channel] {
        let byId = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        return channels.map { channel in
            guard let item = byId[channel.id] else { return channel }
            var moved = channel
            moved.parentId = item.parentId
            moved.position = item.position
            return moved
        }
    }

    /// The ids of everything inside a category, at any depth.
    public static func descendants(of id: String, in channels: [Channel]) -> Set<String> {
        var found: Set<String> = []
        var frontier = [id]
        while let next = frontier.popLast() {
            for child in channels where child.parentId == next && !found.contains(child.id) {
                found.insert(child.id)
                frontier.append(child.id)
            }
        }
        return found
    }

    // MARK: Parts

    /// The parent the sidebar puts it under: a listed category, else the top.
    private static func parent(of channel: Channel, in listed: [Channel]) -> String? {
        guard let id = channel.parentId, listed.contains(where: { $0.id == id && $0.type == .category }) else { return nil }
        return id
    }

    /// In the sidebar's order: by position, the server's order breaking ties.
    private static func children(of parentId: String?, _ listed: [Channel]) -> [Channel] {
        listed.enumerated().filter { parent(of: $0.element, in: listed) == parentId }
            .sorted { ($0.element.position, $0.offset) < ($1.element.position, $1.offset) }
            .map(\.element)
    }

    private static func channelsIn(_ parentId: String?, _ listed: [Channel]) -> [Channel] {
        children(of: parentId, listed).filter { $0.type != .category }
    }

    private static func categoriesIn(_ parentId: String?, _ listed: [Channel]) -> [Channel] {
        children(of: parentId, listed).filter { $0.type == .category }
    }

    /// What is left beside it once it goes, channels first.
    private static func siblings(in parentId: String?, _ listed: [Channel], without id: String) -> [Channel] {
        (channelsIn(parentId, listed) + categoriesIn(parentId, listed)).filter { $0.id != id }
    }

    private static func numbered(_ ordered: [Channel], parent: String?) -> [ReorderItem] {
        ordered.enumerated().map { ReorderItem(id: $1.id, parentId: parent, position: $0) }
    }

    /// Only what moves: a drop that changes nothing sends nothing.
    private static func changed(_ items: [ReorderItem], from listed: [Channel]) -> [ReorderItem] {
        let before = Dictionary(listed.map { ($0.id, (parent(of: $0, in: listed), $0.position)) }, uniquingKeysWith: { first, _ in first })
        let moves = items.filter { item in
            guard let (parent, position) = before[item.id] else { return true }
            return parent != item.parentId || position != item.position
        }
        return moves.isEmpty ? [] : items
    }

    /// How many categories enclose something made under `parentId`.
    private static func depth(under parentId: String?, in listed: [Channel]) -> Int {
        var depth = 0
        var id = parentId
        var seen: Set<String> = []
        while let current = id, !seen.contains(current), let category = listed.first(where: { $0.id == current }) {
            seen.insert(current)
            depth += 1
            id = category.parentId
        }
        return depth
    }

    /// How many levels of categories a category is, itself included.
    private static func categoryHeight(_ id: String, in listed: [Channel]) -> Int {
        let inner = listed.filter { $0.parentId == id && $0.type == .category }
        return 1 + (inner.map { categoryHeight($0.id, in: listed) }.max() ?? 0)
    }
}
