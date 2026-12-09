import Foundation
import Testing
@testable import FluxDM

// src/lib/dm-keys/__tests__/scenarios-notes.test.ts, test for test: notes to yourself in the
// scenario simulator (DMFakes/DMSimulator.swift, notesWeights): the extended runs, with Alice
// writing notes from her computers (alone and while a rotation, a removal, a restore or a thief's
// write lands) and the server storing notes of its own making as hers. Over every step: every
// computer of hers that read a note goes on reading it (no history lost after rotations, removals,
// start overs, reinstalls, restores), no key outside her account opens one (the server never reads
// them), a removed computer reads none written after, and none the server made is shown with its
// own key or a key known replaced; after the quiet period, a note from each of her computers reads
// on all. SIM_RUNS, SIM_STEPS and SIM_SEED run more (the report's runs: 1000 x 30).

private let env = ProcessInfo.processInfo.environment
private let RUNS = Int(env["SIM_RUNS"] ?? "") ?? 40
private let STEPS = Int(env["SIM_STEPS"] ?? "") ?? 30
private let FIRST = Int(env["SIM_SEED"] ?? "") ?? 1

@Suite(.serialized) struct DMScenarioNotesTests {
    @Suite("scenario simulator, notes to yourself") struct Runs {
        @Test("holds every invariant over 40 sequences of 30 steps with notes", .timeLimit(.minutes(20)))
        func holdsEveryInvariantWithNotes() async throws {
            var failures: [String] = []
            var seed = FIRST
            while seed < FIRST + RUNS && failures.count < 5 {
                defer { seed += 1 }
                let options = DMSimulator.Options(extended: true, notes: true)
                if let violation = try await DMSimulator.outcome(DMSimulator.generate(seed, STEPS, DMSimulator.notesWeights), options) {
                    failures.append("seed \(seed): \(violation.message)")
                }
            }
            #expect(failures.isEmpty, Comment(rawValue: failures.joined(separator: "\n")))
        }
    }
}
