import Foundation
import Testing
@testable import FluxDM

// src/lib/dm-keys/__tests__/scenarios.test.ts, test for test: the scenario simulator
// (DMFakes/DMSimulator.swift) over seeded sequences: every invariant holds after every step and
// after the quiet period. SIM_RUNS, SIM_STEPS and SIM_SEED run more (the report's runs were
// thousands); a failure is shrunk to a minimal sequence, which becomes a test below.

private let env = ProcessInfo.processInfo.environment
private let RUNS = Int(env["SIM_RUNS"] ?? "") ?? 40
private let STEPS = Int(env["SIM_STEPS"] ?? "") ?? 20
private let FIRST = Int(env["SIM_SEED"] ?? "") ?? 1

private typealias S = DMSimulator.Step

/// Holds every invariant, start to quiet period.
private func holds(_ steps: [DMSimulator.Step]) async throws {
    #expect(try await DMSimulator.outcome(steps)?.message == nil)
}

@Suite(.serialized) struct DMScenarioTests {
    @Suite("scenario simulator") struct Runs {
        @Test("holds every invariant over 40 seeded sequences of 20 steps", .timeLimit(.minutes(20)))
        func holdsEveryInvariant() async throws {
            var failures: [String] = []
            var seed = FIRST
            while seed < FIRST + RUNS && failures.count < 3 {
                defer { seed += 1 }
                let steps = DMSimulator.generate(seed, STEPS)
                guard let violation = try await DMSimulator.outcome(steps) else { continue }
                let minimal = await DMSimulator.shrink(steps, violation.invariant)
                failures.append("seed \(seed): \(violation.message)\n  minimal: [\(minimal.map(\.description).joined(separator: ", "))]")
            }
            #expect(failures.isEmpty, Comment(rawValue: failures.joined(separator: "\n")))
        }

        // Not one of the desktop's tests: the generator here draws what the desktop's draws (mulberry32
        // in JavaScript's 32-bit arithmetic), so a seed names the same steps on both. The values are
        // the desktop's generate() run under Node.
        @Test("draws the desktop's steps from a seed")
        func drawsTheDesktopsSteps() {
            let draw = DMSimulator.prng(1)
            #expect((0..<5).map { _ in draw() } == [0.6270739405881613, 0.002735721180215478, 0.5274470399599522, 0.9810509674716741, 0.9683778982143849])
            let shown = { (steps: [DMSimulator.Step]) in steps.map { "\($0.op.rawValue)(\($0.a),\($0.b))" }.joined(separator: " ") }
            #expect(shown(DMSimulator.generate(1, 12)) == "loseNextAnswer(2,527) forge(968,281) failNextWrite(720,425) forge(455,488) bobSends(403,247) bobSends(489,67) restart(767,285) bobSends(42,427) failNextWrite(798,294) bobSends(658,546) putBack(192,720) restart(770,994)")
            #expect(shown(DMSimulator.generate(4294967295, 12)) == "hostileWrite(189,715) thiefLinks(845,539) snapshot(475,135) forge(871,189) remove(738,475) putBack(915,102) bobSends(392,920) hostileWrite(791,852) aliceSends(91,515) addByLink(307,19) restart(253,514) restart(209,396)")
            #expect(shown(DMSimulator.generate(100008, 12, DMSimulator.extendedWeights)) == "hostileWrite(750,338) hostileWrite(265,578) putBack(124,719) addByLink(911,962) aliceSends(216,412) forge(312,209) bobSetsUp(377,512) newRecoveryKey(39,364) aliceSends(220,643) forgeSwap(925,404) forgePlanted(814,490) forgeSwap(633,624)")
            #expect(shown(DMSimulator.generate(200387, 12, DMSimulator.notesWeights)) == "restart(38,515) failNextWrite(666,647) forgePlanted(994,402) hostileWrite(851,234) steal(468,158) wake(338,669) aliceNotes(596,694) restart(824,113) restore(46,842) remove(143,155) bobAccepts(734,124) aliceSends(432,928)")
        }
    }

    /// Minimal sequences the simulator found, each a bug fixed since: they hold every invariant now.
    @Suite("scenario simulator, reproductions") struct Reproductions {
        // A removed computer comes back by the recovery key; the server is restored to before that.
        // The Mac puts its version back under the number of the computer's own join, so the computer
        // took the Mac's version for its own, never walked it, and never wrote itself in again.
        @Test("a version another computer put back under this computer's own number is walked, not taken for its own", .timeLimit(.minutes(1)))
        func aVersionAnotherComputerPutBackUnderThis() async throws {
            try await holds([S(.remove, 536, 799), S(.snapshot, 496, 179), S(.unlock, 232, 686), S(.restore, 793, 345)])
        }

        // After a restore from before a new recovery key, a new computer joins the restored copy by an
        // older recovery key; the others' Put mine back left it out, which the server refuses.
        @Test("Put mine back takes along a computer that joined the restored copy by writing itself in", .timeLimit(.minutes(1)))
        func putMineBackTakesAlongAComputerThat() async throws {
            try await holds([
                S(.addByLink, 459, 877), S(.snapshot, 137, 188), S(.bobSetsUp, 401, 475), S(.newRecoveryKey, 958, 785),
                S(.restore, 898, 495), S(.addByKey, 863, 403),
            ])
        }

        @Test("computers added after a restore's snapshot, and one removed before, end with the same computers everywhere", .timeLimit(.minutes(1)))
        func computersAddedAfterARestoresSnapshotAndOne() async throws {
            try await holds([
                S(.snapshot, 339, 103), S(.remove, 40, 61), S(.addByLink, 914, 365), S(.addByLink, 701, 18),
                S(.addByKey, 923, 116), S(.restore, 831, 967),
            ])
        }

        // A restore from before a removal makes the removed laptop a member of the server's copy
        // again; it writes itself in there under a new id. The Mac's Put mine back (an approved
        // removal) took that new id in, as a computer that joined, and sealed it the new backup key.
        @Test("Put mine back from before a removal doesn't take in a computer that joined the restored copy", .timeLimit(.minutes(1)))
        func putMineBackFromBeforeARemovalDoesnt() async throws {
            try await holds([S(.addByLink, 738, 255), S(.snapshot, 599, 110), S(.remove, 302, 539), S(.restore, 504, 228)])
        }

        // The stolen laptop writes the key accepted for Bob as one of its own, dated back. The others
        // kept their own and didn't write it over (not news to them), so a computer linked next took
        // the planted key, and sealed to it what it sent Bob.
        @Test("a contact entry a stolen computer planted, dated back, is written over before a new computer takes it", .timeLimit(.minutes(1)))
        func aContactEntryAStolenComputerPlantedDated() async throws {
            try await holds([S(.steal, 919, 137), S(.bobSetsUp, 628, 843), S(.hostileWrite, 827, 270), S(.addByLink, 985, 800)])
        }

        // The Laptop removes the Mac; the server is restored to before that, and the Mac (a member
        // there again) and a new PC write to it, past the Laptop's version number. The Laptop took the
        // server's newer versions for ones it couldn't check, not for a server gone back, so it never
        // offered to put the removal back; its writes were refused for good.
        @Test("a server gone back and written past this computer's number is still taken for one gone back", .timeLimit(.minutes(1)))
        func aServerGoneBackAndWrittenPastThis() async throws {
            try await holds([S(.snapshot, 121, 324), S(.remove, 767, 12), S(.restore, 814, 142), S(.addByKey, 903, 567)])
        }

        // On the server's restored copy, a new recovery key seals a new backup key for the Mac: its Put
        // mine back showed only the write keys of backup keys it held before, and was refused for good.
        @Test("Put mine back shows the write key of a backup key sealed for it since", .timeLimit(.minutes(1)))
        func putMineBackShowsTheWriteKeyOf() async throws {
            try await holds([
                S(.snapshot, 116, 949), S(.addByKey, 788, 931), S(.restore, 853, 429), S(.addByLink, 787, 705),
                S(.unlock, 722, 252), S(.steal, 757, 465), S(.newRecoveryKey, 983, 703),
            ])
        }

        // A server restored to before the removal of the laptop, which alone holds that copy's backup
        // key: the computers that joined since (a new recovery key) held none of its backup keys, so
        // Put mine back refused for want of a write key, though its approved removal needs none.
        @Test("Put mine back with an approval doesn't need the write key of the server's copy", .timeLimit(.minutes(1)))
        func putMineBackWithAnApprovalDoesntNeed() async throws {
            try await holds([
                S(.remove, 569, 536), S(.snapshot, 740, 183), S(.newRecoveryKey, 92, 291), S(.addByKey, 915, 693),
                S(.addByLink, 996, 431), S(.addByKey, 256, 288), S(.remove, 311, 501), S(.restore, 139, 180),
            ])
        }

        // A computer, locked while the server lied about Bob's key (saying he set up), took the lie on
        // its first sighting of him; joining the account later, it kept that over the key the account
        // had accepted, and sealed to the server's key.
        @Test("a computer joining takes the account's key for someone over what it saw of them before", .timeLimit(.minutes(1)))
        func aComputerJoiningTakesTheAccountsKeyFor() async throws {
            try await holds([
                S(.snapshot, 491, 347), S(.addByLink, 277, 442), S(.restore, 154, 793), S(.addByLink, 491, 793),
                S(.lie, 162, 847),
            ])
        }

        // The Mac sealed a message to a key the server swapped in for Bob (taken quietly: he wasn't set
        // up). Another computer's newer entry for Bob, merged in, lacked that key in the keys that
        // opened his messages, and the Mac could no longer read its own message.
        @Test("merging people's keys keeps the keys of theirs each computer opened messages with", .timeLimit(.minutes(1)))
        func mergingPeoplesKeysKeepsTheKeysOfTheirs() async throws {
            try await holds([
                S(.snapshot, 359, 856), S(.lie, 965, 408), S(.aliceSends, 722, 85), S(.restore, 677, 742),
                S(.addByLink, 992, 855), S(.bobSetsUp, 270, 633),
            ])
        }

        // The Mac removes the laptop; the server is restored to before that, a PC joins the restored
        // copy (the laptop a member there again) and removes no one; the Mac, unable to check that
        // line, takes it by the newest recovery key. The copy seals the laptop the Mac removed: every
        // ordinary write of the Mac's was refused, and nothing said why.
        @Test("a computer the server's copy has back after its removal is said so, and removed again", .timeLimit(.minutes(1)))
        func aComputerTheServersCopyHasBackAfter() async throws {
            try await holds([
                S(.snapshot, 788, 520), S(.remove, 338, 237), S(.restore, 987, 887), S(.addByLink, 771, 669),
                S(.sleep, 416, 792), S(.addByKey, 214, 529), S(.remove, 18, 953),
            ])
        }

        // From 60-step runs: another computer puts its version back after a restore, then removes the
        // Mac, under numbers below a third computer's, which ignored that news and sealed with the key
        // the Mac holds.
        @Test("a computer whose server is off its line hears every change of the backup", .timeLimit(.minutes(1)))
        func aComputerWhoseServerIsOffItsLine() async throws {
            try await holds([
                S(.addByLink, 705, 118), S(.addByKey, 147, 214), S(.snapshot, 36, 920), S(.addByLink, 350, 686),
                S(.newRecoveryKey, 0, 577), S(.restore, 178, 844), S(.putBack, 323, 0), S(.remove, 8, 600),
                S(.aliceSends, 33, 872),
            ])
        }

        // The laptop's removal lost by a restore, the server written to past its number: the laptop
        // was stuck; and once put back, a computer lost a key of Bob's it had read with.
        @Test("a server naming a replaced key has gone back, and keys of theirs that opened messages are kept", .timeLimit(.minutes(1)))
        func aServerNamingAReplacedKeyHasGone() async throws {
            try await holds([
                S(.restart, 550, 286), S(.snapshot, 871, 705), S(.remove, 485, 166), S(.restore, 66, 598),
                S(.addByKey, 222, 407), S(.lie, 815, 235), S(.sleep, 563, 736), S(.addByLink, 897, 939),
                S(.newRecoveryKey, 195, 601), S(.sleep, 549, 683), S(.unlock, 933, 908), S(.addByLink, 350, 310),
                S(.aliceSends, 606, 174), S(.bobSetsUp, 142, 727), S(.wake, 225, 485), S(.forge, 697, 315),
            ])
        }

        @Test("a computer brought in again after restores keeps reading what it sent", .timeLimit(.minutes(1)))
        func aComputerBroughtInAgainAfterRestoresKeeps() async throws {
            try await holds([
                S(.snapshot, 427, 489), S(.addByKey, 490, 707), S(.sleep, 651, 273), S(.sleep, 168, 99),
                S(.snapshot, 446, 489), S(.addByLink, 352, 905), S(.sleep, 976, 971), S(.snapshot, 461, 331),
                S(.restore, 951, 127), S(.addByKey, 21, 664), S(.lie, 231, 46), S(.wake, 775, 654),
                S(.aliceSends, 163, 939), S(.bobSetsUp, 60, 235), S(.bobSends, 563, 649),
            ])
        }

        // The Mac removes the laptop; a restore loses it; a PC joins the restored copy and removes the
        // Mac, sealing the new key for the laptop; the Mac comes back on that version, which it can't
        // write to, and the server goes back again. The Mac put that key back, which the laptop holds.
        @Test("a key a computer this one removed holds is never put back: removing it again does that", .timeLimit(.minutes(1)))
        func aKeyAComputerThisOneRemovedHolds() async throws {
            try await holds([
                S(.snapshot, 294, 140), S(.bobSetsUp, 932, 304), S(.remove, 942, 150), S(.restore, 550, 327),
                S(.addByKey, 638, 988), S(.remove, 807, 507), S(.putBack, 6, 843), S(.unlock, 497, 213),
                S(.restore, 467, 158),
            ])
        }

        // A computer that first meets Bob through the server's lie starts the account over; when the
        // server is honest again, Bob's own key looked older, and the codes matching did nothing.
        @Test("a computer that took a swapped key at first sight takes Bob's own once the codes match", .timeLimit(.minutes(1)))
        func aComputerThatTookASwappedKeyAt() async throws {
            try await holds([
                S(.snapshot, 100, 616), S(.newRecoveryKey, 861, 795), S(.restore, 569, 549), S(.addByKey, 474, 40),
                S(.addByLink, 96, 471), S(.lie, 132, 762), S(.startOver, 566, 423), S(.addByLink, 691, 552),
                S(.aliceSends, 78, 768),
            ])
        }

        // Bob sets up again on a new computer after a restore lost his first setup: his first
        // computer takes the new key with his recovery key, as his app asks.
        @Test("Bob's first computer takes his new setup with the recovery key", .timeLimit(.minutes(1)))
        func bobsFirstComputerTakesHisNewSetupWith() async throws {
            try await holds([
                S(.snapshot, 389, 634), S(.bobSetsUp, 145, 364), S(.restore, 739, 101), S(.bobAdds, 190, 291),
                S(.bobSetsUp, 311, 832),
            ])
        }

        // Bob's laptop, before his account set up again after a restore, writes to Alice under the key
        // the server named then; joining, it took the account's entry for her and lost that key.
        @Test("a computer joining keeps the keys of theirs it read and sent with", .timeLimit(.minutes(1)))
        func aComputerJoiningKeepsTheKeysOfTheirs() async throws {
            try await holds([
                S(.remove, 674, 983), S(.snapshot, 472, 617), S(.bobSetsUp, 321, 618), S(.addByLink, 500, 186),
                S(.remove, 595, 206), S(.restore, 552, 634), S(.bobAdds, 476, 119), S(.bobSends, 643, 266),
            ])
        }

        // Asleep, the Mac's session was one a restore didn't have: it fetched nothing, and was taken for
        // a computer that lost its keys. It is checked once it wakes and signs in again.
        @Test("a computer asleep through a restore is checked once it wakes", .timeLimit(.minutes(1)))
        func aComputerAsleepThroughARestoreIsChecked() async throws {
            try await holds([
                S(.aliceSends, 13, 511), S(.bobSends, 829, 54), S(.newRecoveryKey, 802, 901), S(.wake, 288, 478),
                S(.hostileWrite, 838, 719), S(.thiefLinks, 529, 194), S(.remove, 664, 30), S(.aliceSends, 834, 307),
                S(.bobSetsUp, 373, 518), S(.hostileWrite, 90, 917), S(.restart, 900, 121), S(.aliceSends, 491, 23),
                S(.unlock, 704, 536), S(.aliceSends, 630, 773), S(.snapshot, 754, 653), S(.bobSends, 927, 73),
                S(.bobAdds, 122, 854), S(.sleep, 101, 642), S(.startOver, 413, 573), S(.remove, 231, 470),
                S(.putBack, 909, 404), S(.bobSends, 218, 883), S(.aliceSends, 918, 145), S(.sleep, 929, 231),
                S(.restart, 616, 281), S(.loseNextAnswer, 412, 827), S(.sleep, 16, 408), S(.restore, 326, 990),
            ])
        }

        // A PC joins, a restore loses that, and the stolen laptop writes past the PC's version number:
        // the Mac, still counting the PC in, sealed for it in every write, which the server refused,
        // the laptop's removal too.
        @Test("a write seals only for computers the server's copy seals, so the stolen one can be removed", .timeLimit(.minutes(1)))
        func aWriteSealsOnlyForComputersTheServers() async throws {
            try await holds([
                S(.steal, 451, 56), S(.addByLink, 619, 357), S(.snapshot, 847, 853), S(.addByKey, 835, 385),
                S(.restore, 510, 130), S(.hostileWrite, 705, 104),
            ])
        }

    }
}
