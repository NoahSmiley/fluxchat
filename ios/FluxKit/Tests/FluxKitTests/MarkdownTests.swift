import Foundation
import Testing
@testable import FluxChat

/// The parser reads every case as the desktop's does: Fixtures/markdown-cases.json is written by
/// the desktop's own parser (ios/scripts/markdown-cases.mjs), from its formatting tests' inputs
/// and a corpus of ours. When the desktop's rules change, run the script and this says what moved.
@Suite struct MarkdownTests {
    struct Fixture: Decodable {
        let customEmoji: [String]
        let cases: [Case]
    }

    struct Case: Decodable {
        let input: String
        let plain: String
    }

    static let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/markdown-cases.json")

    /// Each case's expected blocks, as the desktop's JSON with sorted keys.
    static func expected() throws -> [String] {
        let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let cases = try #require(root["cases"] as? [[String: Any]])
        return try cases.map { try canonical($0["blocks"] as Any) }
    }

    static func canonical(_ value: Any) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed]), as: UTF8.self)
    }

    @Test func everyCaseReadsAsTheDesktopReadsIt() throws {
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: Self.file))
        let expected = try Self.expected()
        #expect(fixture.cases.count > 100)
        let custom = Set(fixture.customEmoji)
        var wrong: [String] = []
        for (index, item) in fixture.cases.enumerated() {
            let blocks = Markdown.parse(item.input) { custom.contains($0) }
            let got = try Self.canonical(blocks.map(Self.json))
            if got != expected[index] {
                wrong.append("\(item.input.debugDescription)\n  desktop: \(expected[index])\n  phone:   \(got)")
            }
            let plain = Markdown.plainText(item.input)
            if plain != item.plain {
                wrong.append("\(item.input.debugDescription) plain\n  desktop: \(item.plain.debugDescription)\n  phone:   \(plain.debugDescription)")
            }
        }
        #expect(wrong.isEmpty, "\(wrong.count) differ:\n\(wrong.joined(separator: "\n"))")
    }

    // MARK: The desktop's JSON shape

    static func json(_ block: Markdown.Block) -> [String: Any] {
        switch block {
        case .paragraph(let children): ["type": "paragraph", "children": children.map(json)]
        case let .heading(level, children): ["type": "heading", "level": level, "children": children.map(json)]
        case .subtext(let children): ["type": "subtext", "children": children.map(json)]
        case .list(let list): json(list)
        case .quote(let children): ["type": "quote", "children": children.map(json)]
        case let .code(lang, text): ["type": "code", "lang": lang, "text": text]
        }
    }

    static func json(_ list: Markdown.List) -> [String: Any] {
        ["type": "list", "ordered": list.ordered, "start": list.start,
         "items": list.items.map { ["children": $0.children.map(json), "lists": $0.lists.map(json)] as [String: Any] }]
    }

    static func json(_ inline: Markdown.Inline) -> [String: Any] {
        switch inline {
        case .text(let text): ["type": "text", "text": text]
        case .code(let text): ["type": "code", "text": text]
        case .strong(let c): ["type": "strong", "children": c.map(json)]
        case .em(let c): ["type": "em", "children": c.map(json)]
        case .u(let c): ["type": "u", "children": c.map(json)]
        case .s(let c): ["type": "s", "children": c.map(json)]
        case .spoiler(let c): ["type": "spoiler", "children": c.map(json)]
        case let .link(href, source, embed, c): ["type": "link", "href": href, "source": source, "embed": embed, "children": c.map(json)]
        }
    }
}
