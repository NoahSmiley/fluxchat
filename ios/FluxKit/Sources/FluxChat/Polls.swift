import Foundation
import FluxProtocol

/// Polls as the desktop words and checks them (polls/pollText.ts), with the server's limits
/// (crates/server/src/polls.rs), so Post enables only for a poll the server takes.
public enum PollText {
    public static let maxQuestion = 300
    public static let maxAnswer = 55
    public static let minAnswers = 2
    public static let maxAnswers = 10

    /// How long a poll stays open, in hours, and how the menu says it.
    public static let durations: [(hours: Int, label: String)] = [
        (1, "1 hour"), (4, "4 hours"), (8, "8 hours"), (24, "24 hours"), (72, "3 days"), (168, "1 week"),
    ]
    public static let defaultDuration = 24

    public struct Check: Equatable, Sendable {
        /// Post can go.
        public let ok: Bool
        /// The answers filled in, trimmed: what goes out.
        public let answers: [String]
        /// The fields that repeat an earlier answer.
        public let repeats: [Int]
        /// What to say, if anything: only what filling fields in can't fix.
        public let error: String?
    }

    /// The Create poll form's check: a question; two to ten answers, trimmed, none longer than
    /// its limit and none given twice (any case). Empty answer fields are left out.
    public static func check(question: String, answers fields: [String]) -> Check {
        let answers = fields.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var seen = Set<String>()
        var repeats: [Int] = []
        for (index, field) in fields.enumerated() {
            let key = field.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !key.isEmpty else { continue }
            if !seen.insert(key).inserted { repeats.append(index) }
        }
        let trimmedQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        let tooLong = trimmedQuestion.count > maxQuestion || answers.contains { $0.count > maxAnswer }
        let error: String? = !repeats.isEmpty
            ? "Each answer can be given only once."
            : tooLong ? "Questions take up to \(maxQuestion) characters, answers up to \(maxAnswer)." : nil
        let ok = !trimmedQuestion.isEmpty && (minAnswers...maxAnswers).contains(answers.count) && error == nil
        return Check(ok: ok, answers: answers, repeats: repeats, error: error)
    }

    /// "3 hours left": days from a day and a half on, hours from an hour, else minutes (at least one).
    public static func timeLeft(_ seconds: TimeInterval) -> String {
        func plural(_ n: Int, _ one: String, _ many: String) -> String { "\(n) \(n == 1 ? one : many)" }
        if seconds >= 1.5 * 86_400 { return "\(plural(Int((seconds / 86_400).rounded()), "day", "days")) left" }
        if seconds >= 3600 { return "\(plural(Int((seconds / 3600).rounded()), "hour", "hours")) left" }
        return "\(plural(min(59, max(1, Int((seconds / 60).rounded(.up)))), "minute", "minutes")) left"
    }

    /// The line under a poll: "12 votes · 3 hours left", or "Ended · 12 votes".
    public static func status(voterCount: Int, ended: Bool, secondsLeft: TimeInterval) -> String {
        let votes = "\(voterCount) \(voterCount == 1 ? "vote" : "votes")"
        return ended ? "Ended \u{00B7} \(votes)" : "\(votes) \u{00B7} \(timeLeft(secondsLeft))"
    }

    /// Who chose an answer: "You, tim and maya", "tim, maya and 4 more" (at most eight names).
    public static func chosenBy(_ voterIds: [String], me: String, nameOf: (String) -> String) -> String {
        let names = voterIds.filter { $0 == me }.map { _ in "You" } + voterIds.filter { $0 != me }.map(nameOf)
        let shown = names.count > 8 ? Array(names.prefix(7)) : names
        let rest = names.count - shown.count
        if rest > 0 { return "\(shown.joined(separator: ", ")) and \(rest) more" }
        guard shown.count > 1, let last = shown.last else { return shown.first ?? "" }
        return "\(shown.dropLast().joined(separator: ", ")) and \(last)"
    }

    /// Ended by its time though the server hasn't said so yet (its results then come, or are asked for).
    public static func isOver(_ poll: Poll, now: Date = Date()) -> Bool {
        poll.ended || (Timestamp.parse(poll.endsAt).map { $0 <= now } ?? false)
    }
}

/// "noah", "noah and tim", "noah, tim and 3 others": who reacted (Reactions.tsx formatReactors).
public enum Reactors {
    public static func names(_ names: [String]) -> String {
        guard names.count > 1 else { return names.first ?? "" }
        if names.count == 2 { return "\(names[0]) and \(names[1])" }
        let rest = names.count - 2
        return "\(names[0]), \(names[1]) and \(rest) other\(rest == 1 ? "" : "s")"
    }
}
