import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct ChannelReorderTests {
    /// general, random; Projects (builds, deploys; Archive (old)); Social (memes); and a room.
    let channels = [
        Channel(id: "general", serverId: "s", name: "general", type: .text, position: 0),
        Channel(id: "random", serverId: "s", name: "random", type: .text, position: 1),
        Channel(id: "projects", serverId: "s", name: "projects", type: .category, position: 2),
        Channel(id: "builds", serverId: "s", name: "builds", type: .text, parentId: "projects", position: 0),
        Channel(id: "deploys", serverId: "s", name: "deploys", type: .text, parentId: "projects", position: 1),
        Channel(id: "archive", serverId: "s", name: "archive", type: .category, parentId: "projects", position: 2),
        Channel(id: "old", serverId: "s", name: "old", type: .text, parentId: "archive", position: 0),
        Channel(id: "social", serverId: "s", name: "social", type: .category, position: 3),
        Channel(id: "memes", serverId: "s", name: "memes", type: .text, parentId: "social", position: 0),
        Channel(id: "lounge", serverId: "s", name: "Lounge", type: .voice, position: 0, isRoom: true),
    ]

    func rows(_ items: [ReorderItem]) -> [String] {
        ChannelTree.rows(ChannelReorder.apply(items, to: channels)).map(\.channel.id)
    }

    @Test func theListIsTheSidebars() {
        #expect(ChannelTree.rows(channels).map(\.channel.id)
            == ["general", "random", "projects", "builds", "deploys", "archive", "old", "social", "memes"])
    }

    @Test func aChannelMovesAmongItsNeighbours() {
        // random above general.
        let items = ChannelReorder.move(channels, from: 1, to: 0)
        #expect(rows(items).prefix(2) == ["random", "general"])
        #expect(items.allSatisfy { $0.parentId == nil })
        // Channels come before categories, numbered from 0 together.
        #expect(items == [
            ReorderItem(id: "random", parentId: nil, position: 0), ReorderItem(id: "general", parentId: nil, position: 1),
            ReorderItem(id: "projects", parentId: nil, position: 2), ReorderItem(id: "social", parentId: nil, position: 3),
        ])
    }

    @Test func aChannelGoesUnderTheNearestCategoryAboveIt() {
        // general dropped between deploys and archive: into projects, after deploys.
        let items = ChannelReorder.move(channels, from: 0, to: 5)
        #expect(rows(items) == ["random", "projects", "builds", "deploys", "general", "archive", "old", "social", "memes"])
        #expect(items.contains(ReorderItem(id: "general", parentId: "projects", position: 2)))
        // What it left is numbered again.
        #expect(items.contains(ReorderItem(id: "random", parentId: nil, position: 0)))
        // memes dropped right under Archive's row: into Archive, first.
        let deeper = ChannelReorder.move(channels, from: 8, to: 6)
        #expect(rows(deeper) == ["general", "random", "projects", "builds", "deploys", "archive", "memes", "old", "social"])
        // old dropped above every category: to the top, after random.
        let up = ChannelReorder.move(channels, from: 6, to: 2)
        #expect(rows(up).prefix(3) == ["general", "random", "old"])
    }

    @Test func aCategoryKeepsItsParentAndTakesItsChannelsAlong() {
        // social above projects.
        let items = ChannelReorder.move(channels, from: 7, to: 2)
        #expect(rows(items) == ["general", "random", "social", "memes", "projects", "builds", "deploys", "archive", "old"])
        #expect(items.allSatisfy { $0.parentId == nil })
        // projects dropped below everything: after social.
        let down = ChannelReorder.move(channels, from: 2, to: 9)
        #expect(rows(down) == ["general", "random", "social", "memes", "projects", "builds", "deploys", "archive", "old"])
        // archive dropped among the top's channels still stays in projects (its settings move it).
        let stays = ChannelReorder.move(channels, from: 5, to: 0)
        #expect(stays.isEmpty)
    }

    @Test func aDropInPlaceSendsNothing() {
        #expect(ChannelReorder.move(channels, from: 3, to: 3).isEmpty)
        #expect(ChannelReorder.move(channels, from: 3, to: 4).isEmpty)
        // builds dropped just below projects' row, where it is.
        #expect(ChannelReorder.move(channels, from: 99, to: 0).isEmpty)
    }

    @Test func reparentingPutsItAfterWhatIsThere() {
        let items = ChannelReorder.reparent(channels, id: "general", to: "social")
        #expect(rows(items) == ["random", "projects", "builds", "deploys", "archive", "old", "social", "memes", "general"])
        let category = ChannelReorder.reparent(channels, id: "archive", to: nil)
        #expect(rows(category) == ["general", "random", "projects", "builds", "deploys", "social", "memes", "archive", "old"])
        #expect(ChannelReorder.reparent(channels, id: "builds", to: "projects").isEmpty)
    }

    @Test func aCategoryNeverGoesIntoItselfOrTooDeep() {
        let projects = channels.first { $0.id == "projects" }!
        let choices = ChannelReorder.parentChoices(for: projects, in: channels).map { $0?.id }
        // Not itself, nor archive inside it; social is fine (two levels).
        #expect(choices == [nil, "social"])
        #expect(ChannelReorder.reparent(channels, id: "projects", to: "archive").isEmpty)

        // Three deep already: nothing more under the deepest.
        let deep = channels + [
            Channel(id: "inner", serverId: "s", name: "inner", type: .category, parentId: "archive", position: 1),
        ]
        #expect(ChannelReorder.canCreateCategory(under: "archive", in: deep))
        #expect(!ChannelReorder.canCreateCategory(under: "inner", in: deep))
        let social = deep.first { $0.id == "social" }!
        #expect(!ChannelReorder.parentChoices(for: social, in: deep).contains { $0?.id == "inner" })
        // A channel may go into any category.
        let memes = deep.first { $0.id == "memes" }!
        #expect(ChannelReorder.parentChoices(for: memes, in: deep).count == 1 + 4)
    }
}
