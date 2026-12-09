import Foundation
import Testing
@testable import FluxDM

// src/lib/dm-keys/__tests__/scenarios-review6.test.ts, test for test: review 6's extended runs of
// the scenario simulator (DMFakes/DMSimulator.swift, `extended`): reinstalls, two of the person's
// operations at once, Bob removing a computer, either person accepting a key change, a server
// forging with the key it swapped in, a thief planting a contact key dated ahead; and the
// invariants that a send the app takes is one the real server stores, that no tamper alert comes
// without a hostile version, that nothing is sealed to a planted key, that a thief's linked computer
// is announced. The fake server keeps the versions the real one keeps, and a restore loses the DMs
// stored since its backup. Each reproduction is one class found: review 6's first, then the ones
// its runs at scale found ("Found at scale"); they failed on the desktop until the commit each names
// fixed them. SIM_RUNS, SIM_STEPS and SIM_SEED run more.

private let env = ProcessInfo.processInfo.environment
private let RUNS = Int(env["SIM_RUNS"] ?? "") ?? 40
private let STEPS = Int(env["SIM_STEPS"] ?? "") ?? 25
private let FIRST = Int(env["SIM_SEED"] ?? "") ?? 1

private typealias S = DMSimulator.Step

/// Holds every invariant in an extended run; on a failure, the steps as they ran and the world's
/// notes say what happened.
private func holds(_ steps: [DMSimulator.Step]) async throws {
    let trace = try await DMSimulator.trace(steps, DMSimulator.Options(extended: true))
    #expect(trace.violation?.message == nil, Comment(rawValue: (trace.log + trace.notes).joined(separator: "\n")))
}

@Suite(.serialized) struct DMScenarioReview6Tests {
    @Suite("scenario simulator, review 6's extended runs") struct Runs {
        @Test("holds every invariant over 40 extended sequences of 25 steps", .timeLimit(.minutes(20)))
        func holdsEveryInvariantExtended() async throws {
            var failures: [String] = []
            var seed = FIRST
            while seed < FIRST + RUNS && failures.count < 5 {
                defer { seed += 1 }
                if let violation = try await DMSimulator.outcome(DMSimulator.generate(seed, STEPS, DMSimulator.extendedWeights), DMSimulator.Options(extended: true)) {
                    failures.append("seed \(seed): \(violation.message)")
                }
            }
            #expect(failures.isEmpty, Comment(rawValue: failures.joined(separator: "\n")))
        }
    }

    @Suite("scenario simulator, a known issue (todo.md)") struct KnownIssue {
        // Found at scale (extended seed 100339, 60 steps), and reproduced with no reset at all. The server
        // lies about Bob's key; the person accepts the lie on one computer while the Mac keeps Bob's real
        // key and sends to it; the thief, holding the laptop, writes Bob's entry over with a key of its
        // own dated ahead; the Mac keeps its own view, but no version holds the key it sealed to (an entry
        // dated ahead isn't written over, as another computer's acceptance isn't). Reinstalled, the Mac
        // can't read what it sent. Removing the stolen computer first prevents it. When this passes, the
        // issue is fixed: move it to the reproductions (below, here).
        //
        // The desktop's is `it.fails`: it passes while the run ends in a violation (or throws), and
        // fails once it holds. This one asserts the same.
        @Test("a stolen computer's entry dated ahead, then a reinstall: the Mac can't read what it sent Bob", .timeLimit(.minutes(1)))
        func aStolenComputersEntryDatedAheadThenAReinstall() async {
            let steps = [
                S(.addByKey, 524, 507), S(.lie, 624, 470), S(.race, 297, 466), S(.steal, 427, 720),
                S(.remove, 492, 597), S(.aliceSends, 341, 60), S(.hostileWrite, 237, 464), S(.reinstall, 660, 402),
            ]
            guard let trace = try? await DMSimulator.trace(steps, DMSimulator.Options(extended: true)) else { return }
            #expect(trace.violation != nil, "the known issue no longer reproduces here: \(trace.log.joined(separator: "\n"))")
        }
    }

    @Suite("scenario simulator, review 6's reproductions") struct Reproductions {
        // The laptop is reinstalled (it joins again under a new id); the server is restored from a
        // backup taken before; the Mac puts its version back, which can't seal the laptop's new id
        // (the server's rule) and so leaves it out: the laptop, walking it, says its backup was
        // tampered with (R6-1).
        @Test("a restore that lost a computer's joining, then the other's Put mine back: no tamper alert", .timeLimit(.minutes(1)))
        func aRestoreThatLostAComputersJoiningThen() async throws {
            try await holds([S(.reinstall, 586, 922), S(.snapshot, 279, 771), S(.reinstall, 833, 847), S(.restore, 510, 457)])
        }

        // The same restore: until something puts it back in, the linked computer is ready and sends
        // with no error, and the real server drops every message (R6-2).
        @Test("a computer whose joining a restore lost doesn't send into a server that drops it", .timeLimit(.minutes(1)))
        func aComputerWhoseJoiningARestoreLostDoesnt() async throws {
            try await holds([S(.snapshot, 978, 861), S(.addByLink, 731, 278), S(.restore, 726, 451), S(.aliceSends, 869, 640)])
        }

        // The Mac removes the laptop; the laptop, signed out and locked, starts over (as the app
        // offers). Its ring doesn't carry its own removal; the Mac, entering the new recovery key,
        // says its backup was tampered with (R6-1b).
        @Test("a removed computer that starts over: entering the new recovery key raises no tamper alert", .timeLimit(.minutes(1)))
        func aRemovedComputerThatStartsOverEnteringThe() async throws {
            try await holds([S(.remove, 283, 927), S(.snapshot, 948, 175), S(.restore, 53, 43), S(.startOver, 784, 803)])
        }

        // The stolen laptop writes Bob's entry with a key of the thief's, dated ahead; a computer
        // of Alice's reinstalled after that takes it at first look and seals to it (R6-11).
        @Test("a computer reinstalled after the stolen laptop planted a key as Bob's doesn't seal to it", .timeLimit(.minutes(1)))
        func aComputerReinstalledAfterTheStolenLaptopPlanted() async throws {
            try await holds([
                S(.addByKey, 293, 639), S(.remove, 70, 845), S(.addByLink, 507, 60), S(.steal, 855, 947),
                S(.forge, 704, 655), S(.failNextWrite, 161, 808), S(.hostileWrite, 951, 487), S(.reinstall, 771, 414),
                S(.sleep, 756, 535), S(.aliceSends, 542, 253),
            ])
        }

        // The Mac removes the laptop; a restore loses the removal; the Mac goes on sending with its
        // newer key (the server's is one the laptop holds) and is reinstalled before Put mine back:
        // that key was on the Mac alone, and what it sent since the restore no longer opens there.
        @Test("a computer reinstalled before Put mine back still reads what it sent since the restore", .timeLimit(.minutes(1)))
        func aComputerReinstalledBeforePutMineBackStill() async throws {
            try await holds([
                S(.snapshot, 784, 527), S(.remove, 20, 703), S(.restore, 632, 674), S(.aliceSends, 64, 241),
                S(.reinstall, 830, 948),
            ])
        }

        // Found at scale (extended seed 50, 30 steps). The laptop removes the Mac; a restore loses
        // the removal and PC-4's joining; the laptop puts its version back, listing PC-4 but unable
        // to seal it (the server's rule). A computer linked from the laptop then writes a version
        // without PC-4 (it can't take in a computer nobody sealed): the laptop says its backup was
        // tampered with, and so does the linked computer, for the PC listed and unsealed.
        @Test("a version that leaves out a computer the one before only listed, unsealed: no tamper alert", .timeLimit(.minutes(1)))
        func aVersionThatLeavesOutAComputerThe() async throws {
            try await holds([
                S(.snapshot, 109, 336), S(.addByKey, 239, 129), S(.sleep, 971, 898), S(.remove, 999, 724),
                S(.restore, 98, 328), S(.putBack, 928, 193), S(.addByLink, 529, 253),
            ])
        }

        // Found at scale (extended seed 100008, 60 steps). PC-5 accepts Bob's new key (Bob removed a
        // computer), PC-7 joins and takes it, reads what Bob sends with it; a restore takes Bob's
        // new key out of the server's list; PC-7 removes PC-5: PC-5's entry for Bob is dropped,
        // as the server no longer names that key, and PC-7 no longer reads Bob's messages.
        @Test("removing the computer that accepted a contact's key, after a restore: its messages still open", .timeLimit(.minutes(1)))
        func removingTheComputerThatAcceptedAContactsKey() async throws {
            try await holds([
                S(.bobSetsUp, 750, 338), S(.bobAdds, 265, 578), S(.snapshot, 124, 719), S(.addByKey, 911, 962),
                S(.remove, 39, 364), S(.bobRemoves, 925, 404), S(.race, 633, 624), S(.race, 392, 630),
                S(.bobSends, 536, 251), S(.addByKey, 951, 601), S(.addByKey, 846, 214), S(.unlock, 852, 449),
                S(.restore, 399, 216), S(.bobSends, 96, 226), S(.remove, 199, 618), S(.aliceSends, 14, 423),
            ])
        }

        // Found at scale (extended seed 100012, 60 steps). The Mac is reinstalled (it joins again);
        // a restore loses that; PC-4 joins on the restored server; the Mac puts its version back,
        // under the laptop's version number. The laptop walks from the version before (it isn't
        // its own either), never opening PC-4's: PC-4, sealed but not seen writing itself in, is
        // taken for planted.
        @Test("a computer that joined after a restore, then a Put mine back under another's number: no tamper alert", .timeLimit(.minutes(1)))
        func aComputerThatJoinedAfterARestoreThen() async throws {
            try await holds([S(.snapshot, 885, 114), S(.reinstall, 246, 285), S(.restore, 740, 974), S(.addByKey, 840, 603)])
        }

        // Found at scale (extended seed 63, 30 steps). The laptop is reinstalled (it joins again);
        // a restore loses that; PC-4 joins on the restored server and writes a version under the
        // Mac's number, without the laptop's new id (it never knew it). The Mac took it for another
        // computer's Put mine back and walked it as a newer version: one that left out a computer
        // its own sealed, so "tampered with", where the server had gone behind it.
        @Test("a version under this computer's number that lacks a computer its own lists: the server is behind, not tampered with", .timeLimit(.minutes(1)))
        func aVersionUnderThisComputersNumberThatLacks() async throws {
            try await holds([
                S(.snapshot, 207, 91), S(.reinstall, 787, 868), S(.restore, 6, 495), S(.addByKey, 464, 257),
                S(.aliceSends, 717, 281),
            ])
        }

        // Found at scale (extended seed 100124, 60 steps): a simulator fix. The removed laptop starts
        // over; the Mac, before it even sees that, is reinstalled and enters the new recovery key:
        // the account key it sent with is then only on PC-6, which hasn't entered the new recovery
        // key yet. Until it does (the quiet period has it), the Mac can't read what it sent: not
        // lost, on its way back. The final check still holds the Mac to reading it.
        @Test("a key only on a computer yet to enter the new recovery key, after a start over: on its way back, not lost", .timeLimit(.minutes(1)))
        func aKeyOnlyOnAComputerYetTo() async throws {
            try await holds([
                S(.addByLink, 40, 527), S(.remove, 419, 171), S(.steal, 965, 579), S(.thiefLinks, 978, 971),
                S(.addByKey, 927, 423), S(.sleep, 205, 131), S(.wake, 46, 97), S(.aliceSends, 913, 327),
                S(.startOver, 791, 351), S(.reinstall, 549, 978), S(.aliceSends, 523, 763), S(.wake, 577, 166),
            ])
        }

        // Found at scale (extended seed 100143, 60 steps): a simulator fix. The server swaps in a key
        // for Bob; on the Mac the person accepts it while a message is being sent there (a race):
        // the message goes to the key she accepted, which the invariant took for the swap's victory.
        @Test("a message sent on the computer where the person is just accepting the server's key for Bob", .timeLimit(.minutes(1)))
        func aMessageSentOnTheComputerWhereThe() async throws {
            try await holds([
                S(.remove, 103, 302), S(.forge, 404, 203), S(.lie, 791, 716), S(.addByKey, 655, 437),
                S(.steal, 809, 777), S(.addByKey, 499, 839), S(.remove, 283, 650), S(.remove, 840, 270),
                S(.addByKey, 760, 510), S(.remove, 686, 47), S(.unlock, 186, 843), S(.unlock, 55, 73),
                S(.sleep, 905, 870), S(.race, 741, 948),
            ])
        }

        // Found at scale (extended seed 307, 30 steps). The Mac removes the laptop; a restore loses
        // the removal; the person enters an older recovery key on the laptop, which opens the
        // restored copy: one that seals the laptop's old id again, which it knows was removed. The
        // laptop rightly refuses (removed it again first), and also said its backup was tampered with.
        @Test("a restore that lost a removal, then the older recovery key on the removed computer: no tamper alert", .timeLimit(.minutes(1)))
        func aRestoreThatLostARemovalThenThe() async throws {
            try await holds([S(.snapshot, 856, 721), S(.remove, 742, 667), S(.restore, 58, 128), S(.unlock, 756, 458)])
        }

        // Found at scale (extended seed 360, 30 steps). The Mac removes the laptop; PC-4 joins and
        // removes the Mac; the laptop, removed and locked, starts over: its ring doesn't carry the
        // Mac's removal, which it never saw. PC-4 enters the new recovery key and writes the Mac's
        // removal back in an ordinary version: the laptop took that for a stolen computer's removal.
        @Test("a start over that didn't know of a removal, then a computer that did joins: no tamper alert", .timeLimit(.minutes(1)))
        func aStartOverThatDidntKnowOfA() async throws {
            try await holds([
                S(.remove, 786, 913), S(.addByKey, 140, 111), S(.remove, 203, 398), S(.snapshot, 15, 627),
                S(.restore, 489, 696), S(.startOver, 237, 885),
            ])
        }

        // The same seed, at full length: the only other computer holding the key is asleep. Reading
        // there would fetch; the key is told from its ring.
        @Test("a key only on an asleep computer yet to enter the new recovery key: on its way back, not lost", .timeLimit(.minutes(1)))
        func aKeyOnlyOnAnAsleepComputerYet() async throws {
            try await holds([
                S(.addByLink, 40, 527), S(.remove, 419, 171), S(.steal, 965, 579), S(.forgeSwap, 46, 548),
                S(.restore, 413, 845), S(.thiefLinks, 978, 971), S(.forge, 339, 899), S(.restore, 872, 340),
                S(.addByKey, 927, 423), S(.sleep, 205, 131), S(.aliceSends, 811, 782), S(.bobAccepts, 745, 635),
                S(.race, 842, 399), S(.startOver, 581, 654), S(.wake, 46, 97), S(.steal, 637, 845),
                S(.aliceSends, 913, 327), S(.restart, 442, 898), S(.loseNextAnswer, 83, 689), S(.addByLink, 266, 911),
                S(.loseNextAnswer, 600, 874), S(.bobSends, 229, 939), S(.bobRemoves, 73, 266), S(.addByLink, 869, 32),
                S(.aliceSends, 687, 920), S(.forge, 705, 798), S(.sleep, 664, 768), S(.thiefLinks, 11, 920),
                S(.startOver, 791, 351), S(.reinstall, 549, 978), S(.lie, 537, 987), S(.aliceSends, 523, 763),
            ])
        }

        // Found at scale (extended seed 100124, 60 steps). The Mac removes the stolen linked
        // computer; the laptop, removed before that, starts over, its ring without that removal;
        // PC-6, which knew of it, enters the new recovery key: it took the start over's version,
        // missing a removal it knew, for a stolen computer's dropping it.
        @Test("a start over that didn't know of a removal: the computer that did enters the new recovery key, no tamper alert", .timeLimit(.minutes(1)))
        func aStartOverThatDidntKnowOfARemovalTheOneThatDid() async throws {
            try await holds([
                S(.addByLink, 40, 527), S(.remove, 419, 171), S(.steal, 965, 579), S(.thiefLinks, 978, 971),
                S(.addByKey, 927, 423), S(.sleep, 205, 131), S(.race, 842, 399), S(.wake, 46, 97),
                S(.startOver, 791, 351), S(.reinstall, 549, 978), S(.wake, 329, 121), S(.snapshot, 670, 562),
                S(.unlock, 304, 247),
            ])
        }

        // Found at scale (extended seed 100124, 60 steps). The removed laptop starts over; the Mac
        // enters the new recovery key and removes the stolen linked computer; the server, holding
        // that computer's keys, makes a message "from Bob" sealed with the key the start over
        // replaced. The laptop dated that replacement by its own clock, ahead of the server's which
        // dates messages, and showed the server's message as Bob's.
        @Test("a start over dates the key it replaced by the server's clock: a message the server makes with it isn't Bob's", .timeLimit(.minutes(1)))
        func aStartOverDatesTheKeyItReplaced() async throws {
            try await holds([
                S(.addByLink, 40, 527), S(.remove, 419, 171), S(.steal, 965, 579), S(.thiefLinks, 978, 971),
                S(.addByKey, 927, 423), S(.sleep, 205, 131), S(.wake, 46, 97), S(.startOver, 791, 351),
                S(.unlock, 304, 247), S(.remove, 932, 856), S(.forge, 243, 642),
            ])
        }

        // Found at scale (extended seed 100332, 60 steps). The laptop, removed, starts over and
        // removes PC-4; the Mac, asleep through that, removes PC-5 on its own line, its version
        // listing PC-4 unsealed (the server won't seal a removed computer). The laptop then enters
        // the Mac's recovery key and writes PC-4's removal back in an ordinary version: the Mac
        // took that for a stolen computer dropping a computer its version listed.
        @Test("a removal brought back of a computer the version before only listed, unsealed: no tamper alert", .timeLimit(.minutes(1)))
        func aRemovalBroughtBackOfAComputerThe() async throws {
            try await holds([
                S(.sleep, 274, 86), S(.remove, 763, 856), S(.wake, 226, 353), S(.addByKey, 830, 995),
                S(.startOver, 587, 737), S(.sleep, 247, 165), S(.remove, 291, 213), S(.addByKey, 429, 613),
                S(.remove, 588, 793),
            ])
        }

        // Found at scale (extended seed 307 at full length, 30 steps). The laptop is reinstalled (it
        // joins again under a new id); the Mac removes that new id; a restore goes back to before
        // the laptop even joined again; the laptop, locked, enters the older recovery key: the
        // version it opens doesn't carry a removal it knows (it predates that computer), which it
        // took for one dropped.
        @Test("the older recovery key opens a version from before the removed computer joined: no tamper alert", .timeLimit(.minutes(1)))
        func theOlderRecoveryKeyOpensAVersionFrom() async throws {
            try await holds([
                S(.snapshot, 856, 721), S(.reinstall, 853, 840), S(.remove, 742, 667), S(.restore, 58, 128),
                S(.unlock, 756, 458),
            ])
        }

        // Found at scale (extended seed 993, 30 steps). The Mac sleeps; the laptop takes a new
        // recovery key, is reinstalled, and removes the Mac. The Mac wakes: told it was removed as
        // it starts, it comes back under a new id while its walk runs, and the versions sealed for
        // its old id only read as its being left out, "tampered with".
        @Test("a removed computer that comes back under a new id while it walks: no tamper alert", .timeLimit(.minutes(1)))
        func aRemovedComputerThatComesBackUnderA() async throws {
            try await holds([
                S(.sleep, 717, 488), S(.race, 775, 856), S(.reinstall, 156, 783), S(.remove, 689, 255),
                S(.wake, 771, 543), S(.unlock, 542, 767),
            ])
        }

        // Found at scale (extended seed 100384, 60 steps): a simulator fix, with the app's warning
        // (16967e31). The laptop removes the Mac and sends with its new key; the Mac starts over; the
        // laptop is reinstalled before it enters the new recovery key, so what it sent is lost: the
        // key was only there. The app, open on the laptop before the person reinstalls it, now says
        // to enter the new recovery key first, and the simulated person does.
        @Test("a computer the account moved on from without it isn't reinstalled before it enters the new recovery key", .timeLimit(.minutes(1)))
        func aComputerTheAccountMovedOnFromWithout() async throws {
            try await holds([
                S(.sleep, 948, 270), S(.remove, 837, 118), S(.wake, 616, 277), S(.aliceSends, 465, 290),
                S(.startOver, 766, 392), S(.reinstall, 329, 360),
            ])
        }

        // Found at scale (extended seed 1461, 30 steps). The Mac removes the laptop (a new account
        // key); the stolen linked computer writes a version with only the newest key; the Mac keeps
        // the old one but, comparing with its own ring, found nothing to write back; reinstalled, it
        // takes the server's ring and no longer reads what it sent before the removal.
        @Test("a version that drops an old account key is written over, so a reinstall still reads what that key opens", .timeLimit(.minutes(1)))
        func aVersionThatDropsAnOldAccountKey() async throws {
            try await holds([
                S(.remove, 814, 877), S(.addByLink, 142, 84), S(.steal, 201, 259), S(.hostileWrite, 640, 154),
                S(.reinstall, 996, 218),
            ])
        }

        // Found at scale (extended seed 1427, 30 steps). Linked-5 joins after the server's backup and
        // sleeps; a restore loses its joining; Linked-4 puts its version back (listing Linked-5,
        // unsealed) under Linked-5's version number; PC-6 joins and writes a version without it.
        // Linked-5 wakes and walks that version from its own: it judged whether it had been only
        // listed by the version it trusts, which isn't the server's under that number, and so took
        // its being left out for tampering.
        @Test("a computer whose joining a restore lost, left out by a computer joining after: no tamper alert", .timeLimit(.minutes(1)))
        func aComputerWhoseJoiningARestoreLostLeft() async throws {
            try await holds([
                S(.addByLink, 990, 838), S(.snapshot, 6, 33), S(.addByLink, 134, 959), S(.sleep, 219, 331),
                S(.restore, 503, 101), S(.putBack, 479, 22), S(.addByKey, 348, 848),
            ])
        }

        // Found at scale (extended seed 200132, 45 steps). The Mac removes the linked computer (a new
        // account key); the server swaps in a key for Bob, who isn't set up; Linked-5 joins; the
        // server, holding the removed computer's keys, makes a message "from Bob" (v2, set up)
        // sealed with the replaced key. Linked-5, which never saw that key replaced, showed it and
        // took Bob as set up from it; accepting the swapped key there then had the laptop seal to it.
        @Test("a computer joining after a removal doesn't take a message sealed with the replaced key as Bob's", .timeLimit(.minutes(1)))
        func aComputerJoiningAfterARemovalDoesntTake() async throws {
            try await holds([
                S(.addByLink, 71, 514), S(.race, 315, 117), S(.lie, 795, 100), S(.addByLink, 912, 651),
                S(.forge, 794, 465), S(.aliceAccepts, 85, 752), S(.aliceSends, 526, 895),
            ])
        }

        // Found at scale under the password (extended seed 200387, 45 steps). Her password is reset by
        // email while the Mac, the only computer with her keys, sleeps; the Mac wakes and sends, and
        // is reinstalled before her new password was entered anywhere, which nothing asked of it:
        // what only it had was gone, then excused as the risk she accepted of a reset. Now the Mac
        // learns of the reset from the vault's epoch and asks for the new password before she can
        // reinstall it, which moves its keys to the new vault: nothing is lost, and nothing excused.
        @Test("a reinstall after a reset by email the computer slept through: it asks for the new password first, and nothing is lost", .timeLimit(.minutes(1)))
        func aReinstallAfterAResetByEmailThe() async throws {
            try await holds([
                S(.remove, 38, 515), S(.sleep, 666, 647), S(.newRecoveryKey, 824, 113), S(.wake, 46, 842),
                S(.aliceSends, 432, 928), S(.reinstall, 352, 877), S(.race, 189, 630), S(.bobRemoves, 75, 393),
            ])
        }

        // Found at scale once computers asked for the new password (extended seed 100255, 60 steps).
        // A reset nobody has answered yet; a new computer can open nothing; the thief, holding the
        // laptop, writes a version that raises the Mac's tampering alert; she starts over on the new
        // computer; then, on the Mac, which asks, she enters the new password. The start over is
        // sealed with the new vault already, so the Mac took that as done, though it never took the
        // start over in (the tampering alert kept it from showing as a version it couldn't trust):
        // its keys weren't in the account, and reinstalled, it lost them. Now the password takes in a
        // newer version the vault opens, as unlocking does, carrying the Mac's keys into it.
        @Test("after a start over elsewhere that a tampering alert hid, the new password brings the keys into it", .timeLimit(.minutes(1)))
        func afterAStartOverElsewhereThatATampering() async throws {
            try await holds([
                S(.race, 928, 289), S(.steal, 647, 72), S(.hostileWrite, 78, 563), S(.startOver, 95, 863),
                S(.reinstall, 638, 515),
            ])
        }

        // Found at scale (extended seed 100264, 60 steps). The Mac removes the laptop with the new
        // vault before anyone answered the reset; a restore loses that; the laptop, back, can't open
        // the restored version with the new vault (no computer moved the keys to it yet), and is
        // reinstalled while locked. Nothing is lost: the Mac holds the key, and the laptop reads
        // again once it unlocks. The reinstall's excuse used to call it lost; now a locked computer's
        // reading is on its way back while another of hers holds the key.
        @Test("a computer reinstalled while locked after a reset reads again once unlocked: nothing is excused as lost", .timeLimit(.minutes(1)))
        func aComputerReinstalledWhileLockedAfterAReset() async throws {
            try await holds([
                S(.addByKey, 702, 261), S(.addByLink, 407, 387), S(.snapshot, 659, 233), S(.newRecoveryKey, 315, 429),
                S(.race, 223, 639), S(.restore, 584, 611), S(.unlock, 904, 184), S(.reinstall, 391, 368),
                S(.remove, 828, 755), S(.snapshot, 937, 51), S(.failNextWrite, 837, 42), S(.aliceAccepts, 532, 523),
            ])
        }

        // Found at scale (extended seed 785, 30 steps). After a reset nobody answered yet, a computer
        // added then can open nothing; the thief links a computer of its own, which the Mac announces;
        // the Mac, asked, takes the new password and is reinstalled (its notes go). The added computer
        // unlocks only later, so it never saw the thief's computer join: it isn't one that should have
        // said so (the run counted it by when it was made, not when it came in).
        @Test("a computer that came into the account after the thief's joined isn't held to announcing it", .timeLimit(.minutes(1)))
        func aComputerThatCameIntoTheAccountAfter() async throws {
            try await holds([
                S(.newRecoveryKey, 564, 167), S(.steal, 754, 255), S(.addByLink, 370, 329), S(.thiefLinks, 284, 9),
                S(.reinstall, 750, 123),
            ])
        }

        // Review 8 (R8-1), as a run: the Mac removes the laptop (a new vault key), then the server
        // hands the Mac the vault from before and she enters her password there. Flow D rotates; the
        // old vault key never seals anything again (old-vault-sealed), and after the quiet period no
        // replaced vault key opens the latest version (stale-vault).
        @Test("an old vault handed back after a removal: the app rotates and never seals with it", .timeLimit(.minutes(1)))
        func anOldVaultHandedBackAfterARemoval() async throws {
            try await holds([S(.remove, 0, 1), S(.oldVault, 0, 0), S(.aliceSends, 0, 0), S(.bobSends, 0, 0)])
        }

        // Found at scale under review 8 (extended seed 100091, 60 steps): a password reset (rotated at
        // once), a thief, its removal, then a second reset racing a send. The send went to the key
        // the account had as it began, which the second reset's loot holds; the rotation landed while
        // it was on its way. Not an old password reading anything after the rotation: the run now
        // judges a message by the account's key when its send began.
        @Test("a send racing a rotation went to the key before it: not one sent after", .timeLimit(.minutes(1)))
        func aSendRacingARotationWentToThe() async throws {
            try await holds([
                S(.newRecoveryKey, 340, 294), S(.steal, 377, 662), S(.hostileWrite, 314, 914), S(.remove, 319, 804),
                S(.race, 688, 936),
            ])
        }

        // Found at scale under review 8 (extended seed 100138, 60 steps), excused then, fixed under
        // review 9. Alice's key moves on twice (a reset's rotation, which Bob is shown and doesn't
        // take; then her removal of the Mac, which he takes); the server is restored to between the
        // two. Bob was offered the key in between again, which the removed Mac holds, and once he took
        // it, sealed to it. His computer saw her move on from it: it is never offered again.
        @Test("a key Bob was shown and passed by, named again by a server gone back, isn't offered: the removed Mac reads nothing", .timeLimit(.minutes(1)))
        func aKeyBobWasShownAndPassedBy() async throws {
            try await holds([
                S(.newRecoveryKey, 319, 810), S(.startOver, 587, 461), S(.snapshot, 801, 613), S(.aliceSends, 999, 381),
                S(.wake, 832, 788), S(.hostileWrite, 954, 685), S(.remove, 754, 218), S(.aliceSends, 913, 243),
                S(.bobAccepts, 429, 652), S(.restart, 954, 695), S(.putBack, 65, 585), S(.aliceSends, 362, 333),
                S(.snapshot, 72, 566), S(.addByKey, 57, 914), S(.restore, 832, 92), S(.wake, 904, 381),
                S(.bobAccepts, 548, 710), S(.putBack, 26, 314), S(.bobSends, 66, 901),
            ])
        }

        // Found at scale (extended seed 100268, 60 steps). Two computers join; a restore loses their
        // joining; the Mac removes one on the restored copy (a new vault key) and a reset replaces
        // that. The PC, its own line gone (its "couldn't check" alert up), was handed the removal's
        // vault key, which opens the restored latest: it joined it and wrote, sealing its keys with a
        // vault the account had moved on from. Now it joins a line it can't vouch for only by a
        // rotation, sealing with a new vault key (UnlockResult "stale", rejoin).
        @Test("a vault key handed to a computer off its own line seals nothing: it joins by a rotation", .timeLimit(.minutes(1)))
        func aVaultKeyHandedToAComputerOff() async throws {
            try await holds([
                S(.snapshot, 115, 802), S(.addByKey, 883, 304), S(.addByLink, 757, 625), S(.restore, 182, 207),
                S(.remove, 136, 506), S(.newRecoveryKey, 830, 757), S(.oldVault, 530, 967),
            ])
        }

        // Found at scale (extended seed 100397, 60 steps). PC-5 puts its version back as version 4 on
        // a restored server; a second restore takes the server back to an older copy, and the prune
        // drops that copy's own version 4. Walking from its version 4, PC-5 judged the copy's version
        // 5, written long before, as the one that removed it, and dated its account key's replacement
        // before that key was made: the Mac's message sealed with it since showed as "replaced before
        // it was sent". A version dated before the one a computer trusts no longer follows it.
        @Test("a version dated before the one a computer trusts doesn't replace its key: what was sealed with it since still reads", .timeLimit(.minutes(1)))
        func aVersionDatedBeforeTheOneAComputer() async throws {
            try await holds([
                S(.snapshot, 680, 501), S(.addByKey, 448, 808), S(.race, 543, 577), S(.race, 913, 929),
                S(.remove, 618, 489), S(.snapshot, 196, 524), S(.oldVault, 487, 438), S(.restore, 466, 816),
                S(.putBack, 750, 784), S(.newRecoveryKey, 850, 157), S(.restore, 827, 78), S(.aliceSends, 396, 944),
            ])
        }

        // Found at scale (extended seed 100021, 60 steps) with the rejoin above. After a restore and a
        // reset, the Mac starts over (the quiet period's last resort), signing the laptop out; the
        // laptop, its line gone, joins by a rotation. Its write lost a race with another (409) and
        // rejoin gave up; once it did go in, the Mac, which no longer counts the laptop in, couldn't
        // check the new key and sent nothing. Rejoin now tries again from the new latest (the server
        // takes the grant only with the write), and the Mac's "couldn't check" alert asks for her
        // password, as the app does: she enters it there too.
        @Test("a computer that rejoins by a rotation after another started over: it tries again on a race, and the other takes the new key with her password", .timeLimit(.minutes(1)))
        func aComputerThatRejoinsByARotationAfter() async throws {
            try await holds([
                S(.remove, 253, 443), S(.snapshot, 343, 902), S(.race, 794, 267), S(.addByKey, 667, 407),
                S(.unlock, 798, 509), S(.restore, 363, 56), S(.remove, 18, 296), S(.steal, 548, 633),
                S(.newRecoveryKey, 192, 266),
            ])
        }

    }
}
