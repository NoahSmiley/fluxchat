import CryptoKit
import Foundation
@testable import FluxDM
@testable import FluxProtocol

// The desktop's randomized scenario simulator (src/lib/dm-keys/__tests__/simulator.ts), op for op
// and invariant for invariant, over the phone's account (DMKeyAccount) and the desktop's fakes
// ported (FakeDMServer.swift, DMComputers.swift, DMHostile.swift): sequences of real operations by
// Alice's computers (two to four) and Bob's (one or two), a stolen computer of Alice's that writes
// hostile versions within the server's rules, failed and lost writes, restores of the server's
// database to an earlier snapshot, and a server that lies about Bob's key. Invariants are checked
// after every step, and the sequence ends with a quiet period in which Alice does only what the app
// offers her (docs/E2EE.md). A sequence is a list of steps drawn from a seed by the desktop's own
// generator, bit for bit, so a seed draws the same steps here as there and a failure replays;
// shrink() cuts it to a minimal one.
//
// The account's secret is the vault key her password opens (docs/E2EE.md, "The password"), which
// replaced 0.7's recovery key. The ops keep their names so that seeds and reproductions replay:
// addByKey and addByLink are a new computer signing in with the password (linking is gone),
// newRecoveryKey is her password reset by email, or changed (the vault dropped, its epoch moved on;
// every computer holding her keys learns of it and asks for the new password, which moves them to
// a new vault), thiefLinks is the stolen computer handing a computer of the thief's its backup key,
// and every removal and start over makes a new vault key, which replaces the vault Athion holds
// when she confirms (a compare and swap) before the change seals the new backup key with it.
// Notes to yourself (notesWeights, with `notes`): Alice's notes to herself, in the DM whose two
// people are both her, are held to the same invariants as messages, plus their own: nobody else's
// key opens one, and none the server makes is shown with a key of its own or one known replaced.
//
// Where Swift isn't JavaScript:
// - The world is an actor: between two awaits nothing else of it runs, as between two awaits in the
//   desktop's page. Two operations at once (race) are two child tasks on it, as Promise.all's two
//   promises interleave at their awaits.
// - The desktop's SimComputer tells the world who is signing in before its session is made; the
//   ported Computer is final, so the name rides in a task-local the session wrapper reads
//   (server.wrapAPI, in place of replacing server.apiFor). The desktop's Proxy over each session
//   is a PatchedAPI, and the session under it (the WeakMap `inner`) is the PatchedAPI's base.
// - Reading an account's state takes an await; what the desktop reads of one at one moment
//   (a person's key from the record, the ring in use or the record's ring) is read in one go here.
// - Each world's fake server keeps its own clock, from 2026-12-06T12:00:00Z (FakeDMServer.swift);
//   the desktop's worlds in one test file share one that runs on.

private let DM = "dm-ab"
/// Alice's notes to herself: the DM whose two people are both her.
private let NOTES = "dm-aa"

enum DMSimulator {
    /// What a step does (simulator.ts OpName).
    enum Op: String, Sendable, Equatable {
        case aliceSends, bobSends, addByKey, addByLink, remove, newRecoveryKey, restart, sleep, wake, failNextWrite, loseNextAnswer
        case snapshot, restore, putBack, unlock, bobSetsUp, bobAdds, steal, hostileWrite, thiefLinks, lie, startOver, forge
        case reinstall, race, bobRemoves, aliceAccepts, bobAccepts, forgeSwap, oldVault, plantKey, forgePlanted
        case aliceNotes, raceNotes, forgeNote
    }

    /// Ops and their weights, in the order the desktop's object lists its keys (the draw walks them in it).
    typealias Weights = [(op: Op, weight: Int)]

    /// What a step does, with two numbers that pick among what is possible when it runs.
    static let weights: Weights = [
        (.aliceSends, 10), (.bobSends, 8), (.addByKey, 3), (.addByLink, 3), (.remove, 4), (.newRecoveryKey, 3), (.restart, 6), (.sleep, 4),
        (.wake, 5), (.failNextWrite, 3), (.loseNextAnswer, 2), (.snapshot, 3), (.restore, 2), (.putBack, 4), (.unlock, 3), (.bobSetsUp, 2),
        (.bobAdds, 1), (.steal, 2), (.hostileWrite, 5), (.thiefLinks, 2), (.lie, 1), (.startOver, 1), (.forge, 2),
    ]

    /// Review 6's runs (`extended`): the original steps, plus a computer reinstalled (its data cleared,
    /// then unlocked by the person), two of the person's operations at once, Bob removing one of his
    /// computers, and either person accepting the other's key change as the notice offers; and since
    /// review 8, the server handing a computer of hers a vault she replaced (oldVault).
    static let extendedWeights: Weights = weights + [
        (.reinstall, 3), (.race, 4), (.bobRemoves, 2), (.aliceAccepts, 2), (.bobAccepts, 3), (.forgeSwap, 2), (.oldVault, 2), (.plantKey, 3),
        (.forgePlanted, 4),
    ]

    /// Notes to yourself (docs/E2EE.md, "Notes to yourself"), on top of the extended runs: Alice writes
    /// notes from her computers, alone or while another of her operations lands (a rotation, a removal,
    /// a restore's Put mine back...), and the server stores notes of its own making as hers (with a key
    /// of its own, or one a removed or stolen computer held). Run with `notes` (Options).
    static let notesWeights: Weights = extendedWeights + [(.aliceNotes, 8), (.raceNotes, 4), (.forgeNote, 2)]

    struct Step: Sendable, Equatable, CustomStringConvertible {
        var op: Op
        var a: Int
        var b: Int

        init(_ op: Op, _ a: Int, _ b: Int) {
            self.op = op
            self.a = a
            self.b = b
        }

        /// As the desktop's tests write a step.
        var description: String { "{ op: \"\(op.rawValue)\", a: \(a), b: \(b) }" }
    }

    /// What else review 6's runs check (`extended`): a message the app sends without an error is one
    /// the real server stores (ws/handler/dm.rs drops a set-up account's DMs from a session that isn't
    /// one of the computers its latest version seals); with no hostile version written, no computer
    /// says its backup was tampered with; and no step makes the person's computers write more versions
    /// than the real server takes in a minute.
    struct Options: Sendable {
        var extended = false
        /// Extended invariants not to check (to look past a class already found).
        var ignore: [String] = []
        /// Notes to yourself too: the quiet period ends with a note from each of Alice's computers, read on all.
        var notes = false
    }

    /// An invariant that doesn't hold: which one, and what was seen.
    struct Violation: Error, Sendable, CustomStringConvertible {
        let invariant: String
        let detail: String

        init(_ invariant: String, _ detail: String) {
            self.invariant = invariant
            self.detail = detail
        }

        var message: String { "\(invariant): \(detail)" }
        var description: String { message }
    }

    /// A small, fast, seeded generator (mulberry32), as JavaScript computes it: 32-bit words,
    /// Math.imul's low 32 bits of the product, >>> a logical shift.
    static func prng(_ seed: Int) -> () -> Double {
        var a = UInt32(truncatingIfNeeded: seed)
        return {
            a = a &+ 0x6d2b79f5
            var t = a
            t = (t ^ (t >> 15)) &* (t | 1)
            t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
            return Double(t ^ (t >> 14)) / 4294967296
        }
    }

    /// `length` steps drawn from `seed`.
    static func generate(_ seed: Int, _ length: Int, _ table: Weights = DMSimulator.weights) -> [Step] {
        let rnd = prng(seed)
        let total = table.reduce(0) { $0 + $1.weight }
        var steps: [Step] = []
        for _ in 0..<max(length, 0) {
            var r = rnd() * Double(total)
            var op = table[0].op
            for (n, w) in table {
                r -= Double(w)
                if r < 0 {
                    op = n
                    break
                }
            }
            let a = Int((rnd() * 1000).rounded(.down))
            let b = Int((rnd() * 1000).rounded(.down))
            steps.append(Step(op, a, b))
        }
        return steps
    }

    /// `steps` replayed, with the world's log and notes: for reading a failure.
    struct Trace: Sendable {
        var violation: Violation?
        var log: [String]
        var notes: [String]
    }

    /// Runs `steps` on `world`, checking as it goes; throws the first Violation.
    private static func replay(_ world: World, _ steps: [Step]) async throws {
        try await world.start()
        for (i, step) in steps.enumerated() {
            try await world.run(step, i)
            if i % 4 == 3 { try await world.checkKept() }
        }
        try await world.settleDown()
    }

    static func trace(_ steps: [Step], _ options: Options = Options()) async throws -> Trace {
        let world = World(options)
        do {
            try await replay(world, steps)
            return Trace(violation: nil, log: await world.log, notes: await world.notes)
        } catch let violation as Violation {
            return Trace(violation: violation, log: await world.log, notes: await world.notes)
        }
    }

    /// The violation `steps` end in, if any (only Violations: anything else is a bug in the simulator).
    static func outcome(_ steps: [Step], _ options: Options = Options()) async throws -> Violation? {
        do {
            try await replay(World(options), steps)
            return nil
        } catch let violation as Violation {
            return violation
        }
    }

    private enum Raced: Sendable {
        case done(Violation?)
        case hung
    }

    /// outcome(), or `.hung` when it doesn't finish within `limit` (it runs on, as the desktop's
    /// Promise.race leaves it). Anything but a Violation counts as none.
    private static func outcome(_ steps: [Step], _ options: Options, within limit: Duration) async -> Raced {
        await withCheckedContinuation { (k: CheckedContinuation<Raced, Never>) in
            let answered = Locked(false)
            let answer = { @Sendable (r: Raced) in
                var first = false
                answered.write { done in
                    first = !done
                    done = true
                }
                if first { k.resume(returning: r) }
            }
            let timer = Task {
                try? await Task.sleep(for: limit)
                if !Task.isCancelled { answer(.hung) }
            }
            Task {
                let v = (try? await outcome(steps, options)) ?? nil
                timer.cancel()
                answer(.done(v))
            }
        }
    }

    /// The shortest sequence found that still ends in the same invariant failing. `hung` hears of a
    /// candidate that didn't finish within `limit` (extended runs), which counts as not failing.
    static func shrink(_ steps: [Step], _ invariant: String, _ options: Options = Options(),
                       hung: (@Sendable ([Step]) -> Void)? = nil, limit: Duration = .seconds(60)) async -> [Step] {
        var current = steps
        var size = (current.count + 1) / 2
        while size >= 1 {
            var start = 0
            while start < current.count {
                let candidate = Array(current[..<start]) + Array(current[min(start + size, current.count)...])
                var v: Violation?
                switch await outcome(candidate, options, within: limit) {
                case .done(let found): v = found
                case .hung:
                    hung?(candidate)
                    v = nil
                }
                if v?.invariant == invariant { current = candidate } else { start += size }
            }
            size /= 2
        }
        return current
    }
}

private typealias Op = DMSimulator.Op
private typealias Step = DMSimulator.Step
private typealias Violation = DMSimulator.Violation

/// Something the simulator itself didn't expect (the desktop's TypeError of a null it asserted away).
private struct SimError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

/// An error's message, as the desktop reads `e.message`.
private func messageOf(_ error: Error) -> String {
    if let described = (error as? LocalizedError)?.errorDescription { return described }
    return "\(error)"
}

/// A wire key's id (primitives.ts keyId of parseWireKey(wire)!).
private func wireId(_ wire: String) throws -> String {
    guard let jwk = Keys.parseWire(wire) else { throw SimError("not a key: \(wire)") }
    return try Keys.keyId(jwk)
}

/// Who is signing in, so faults can be aimed at their session (the desktop's SimComputer).
private enum Owner {
    @TaskLocal static var signingIn: String?
}

extension DMKeyAccount {
    /// What the simulator takes for a person's key here, read at one moment (simulator.ts contactOf).
    fileprivate func simContact(_ userId: String) -> ContactKey? {
        local?.contacts[userId] ?? ring?.contacts[userId] ?? local?.ring?.contacts[userId]
    }
}

/// One computer in the world. Read and changed only on the world's actor (unchecked: the async
/// filters the world runs over its computers are closures the compiler can't see stay there).
private final class Comp: @unchecked Sendable {
    let name: String
    let user: String
    let c: Computer
    /// One of its account's computers (not removed).
    var isIn = true
    var online = true
    /// In the thief's hands: it acts against Alice from then on.
    var stolen: Bool
    /// The account keys it held, as a thief keeps them (when stolen, and when removed).
    var loot: [StoredKey] = []
    /// Messages it read as they were sent: it must go on reading them while it is honest.
    var readable: Set<String> = []
    /// Its id when it was removed (a removed computer that starts again takes a new one).
    var removedId: String?
    /// The first key it took for Bob. One the server swapped in is taken on trust (todo.md): while
    /// it still seals to that key, it doesn't count as knowing he set up.
    var firstBobKey: String?
    /// The person accepted, from a notice, the key the server swapped in for Bob: sealing to it is theirs to answer for.
    var acceptedSwap = false
    /// It knew, when the server started lying, that Bob set up under his own key.
    var knewBobBeforeLie = false
    /// The step it was made at, and the last step it was reinstalled at (extended runs).
    var madeAt: Int?
    var reinstalledAt: Int?
    /// The vault epoch her password was last entered at here, as the app keeps it
    /// (src/lib/password/epoch.ts): behind Athion's, a computer holding her keys asks for the new
    /// password. A reinstall forgets it.
    var seenEpoch: Int?
    /// The step it last came into the account at (unlocked, or started over): one made before another
    /// computer joined but locked until after (a reset by email no computer had moved yet) wasn't
    /// there to see it join. Alice's first two were there from the start.
    var joinedAt: Int?

    init(name: String, user: String, c: Computer, stolen: Bool, madeAt: Int) {
        self.name = name
        self.user = user
        self.c = c
        self.stolen = stolen
        self.madeAt = madeAt
    }

    var account: DMKeyAccount { c.account }
}

private struct Sent {
    var message: DirectMessage
    var text: String
    var from: String
    /// Made by a lying server, not by its sender: no honest computer may show it as theirs.
    var forged = false
    /// Computers whose removal stood (the server had it) when it was sent: they must not read it.
    var removedWhenSent: [String]
    /// Alice's account key as the server named it when the send began (a rotation may land meanwhile).
    var aliceKey: String?
    /// A note of Alice's to herself: only her account's computers read it.
    var note = false
    /// A forged note: the id of the key it was made with, or "own" for a key of the server's own.
    var forgedWith: String?
}

private struct Snapshot {
    var users: [String: FakeServer.UserRecord]
    var sessions: FakeServer.SavedSessions
    /// The DMs stored then (extended runs: a restore loses the ones stored since).
    var messages: Int?
}

/// A key the server hands Alice as Bob's, and whether it says he is set up.
private struct Swap: Sendable {
    var key: StoredKey
    var wire: String
    var id: String
    var setUp: Bool
}

/// The next backup write of a computer: fails, or lands with its answer lost.
private enum Fault: Sendable {
    case fail, lose
}

/// A key pair the stolen computer wrote into Alice's ring: when the version that brought it in was
/// taken, the computers of hers that took it in then, and Bob's computers that had met her by then.
private struct RingPlant {
    var key: StoredKey
    var id: String
    var at: String
    var step: Int
    var witnesses: Set<String>
    var bobsKnew: Set<String>
}

/// What unlocking answered, as the simulator reads it: a thrown error is its message as the reason.
private struct Unlocked {
    var ok: Bool
    var reason: String
    var replacedAt: String?

    var json: String {
        if ok { return "{\"ok\":true}" }
        return "{\"ok\":false,\"reason\":\"\(reason)\"" + (replacedAt.map { ",\"replacedAt\":\"\($0)\"" } ?? "") + "}"
    }
}

private actor World {
    let options: DMSimulator.Options
    let server = FakeServer()
    var comps: [Comp] = []
    var sent: [Sent] = []
    var snapshots: [Snapshot] = []
    var log: [String] = []
    /// The vault keys Athion has held for Alice, newest last: her password opens only the newest (a
    /// reset by email replaces it). Every computer gets it only from the password, never stores it.
    var aliceKeys: [String] = []
    /// How many times her vault was dropped (a password reset or changed): Athion's epoch.
    var aliceEpoch = 0
    /// Her account keys as they were at each password change or reset, by id: what the old password could have taken.
    private var passwordLoot: [String: StoredKey] = [:]
    /// The epoch each of her vault keys was made at (a key change's keeps the epoch).
    private var vaultEpochs: [String: Int] = [:]
    /// How many messages were sent when a reset by email found no honest computer holding Alice's
    /// keys (none to ask for the new password and move them to the new vault): what was sent before
    /// may be lost for good (the risk the person accepted), and only that.
    var lostBefore = 0
    var bobKey: String?
    /// Where the quiet period says what the person couldn't do (for reading a failure).
    var notes: [String] = []
    /// The next backup write of a computer, by its name (read by its session, off the world).
    private let faults = Locked<[String: Fault]>([:])
    /// The key the server hands Alice as Bob's (read by her sessions, off the world).
    private let swapBox = Locked<Swap?>(nil)
    private var counter = 0
    /// Extended runs: a version of the thief's making was written (a tamper alert is then expected).
    private var hostile = false
    /// The step running now (extended runs: what joined or was reinstalled when).
    private var stepIndex = -1
    /// Keys a stolen computer wrote into versions as Bob's (it holds their private halves).
    private var plantedKeys: [StoredKey] = []
    private var ringPlants: [RingPlant] = []

    init(_ options: DMSimulator.Options) {
        self.options = options
        // Extended runs keep the versions the real server keeps (each computer's newest too).
        server.realPrune = options.extended
        server.dm(DM, "alice", "bob")
        server.dm(NOTES, "alice", "alice")
        let faults = self.faults
        let swapBox = self.swapBox
        server.wrapAPI = { userId, honest in
            let owner = Owner.signingIn ?? ""
            let putKeyBackup: @Sendable (KeyBackupWrite, String?) async throws -> KeyBackupWritten = { write, grant in
                var fault: Fault?
                faults.write { fault = $0.removeValue(forKey: owner) }
                guard let fault else { return try await honest.putKeyBackup(write, grant: grant) }
                if fault == .lose { _ = try? await honest.putKeyBackup(write, grant: grant) }
                throw FakeError("Failed to fetch")
            }
            guard userId == "alice" else { return PatchedAPI(honest, putKeyBackup: putKeyBackup) }
            let getPublicKeys: @Sendable (String) async throws -> PublicKeyHistory = { id in
                let real = try await honest.getPublicKeys(id)
                guard id == "bob", let swap = swapBox.read({ $0 }) else { return real }
                return PublicKeyHistory(current: swap.wire, setUp: swap.setUp, keys: [PublicKeyHistory.Entry(publicKey: swap.wire)] + real.keys)
            }
            return PatchedAPI(honest, getPublicKeys: getPublicKeys, putKeyBackup: putKeyBackup)
        }
    }

    private func note(_ text: String) {
        notes.append(text)
    }

    /// The key the server hands Alice as Bob's, if it lies.
    private var swapped: Swap? {
        get { swapBox.read { $0 } }
        set { swapBox.write { $0 = newValue } }
    }

    /// Signs `comp` in, telling its session whose it is (SimComputer.signIn).
    private func signIn(_ comp: Comp, _ userId: String) async throws {
        let c = comp.c
        try await Owner.$signingIn.withValue(comp.name) {
            _ = try await c.signIn(userId)
        }
    }

    /// Whether the real server stores what `c` sends now (ws/handler/dm.rs send_dm): once the account
    /// set up, only from a session that said it is a computer the latest version seals.
    private func realServerStores(_ c: Comp) -> Bool {
        guard let latest = server.user(c.user).backups.last else { return true }
        let session: any DMKeysAPI = c.c.api
        let inner = (session as? PatchedAPI)?.base ?? session
        guard let device = server.boundDevice(inner) else { return false }
        return present(latest.deviceKeys[device])
    }

    // MARK: - Approvals

    /// The approval for removing computer `id` from `by`: in extended runs, for exactly the change the
    /// app's dialog names (src/stores/crypto.ts approve: the computer, and the new key it made), as
    /// the real server binds a grant; else one for any change, as the runs before review 6 had it.
    private func removalGrant(_ by: Comp, _ id: String) async -> String {
        if !options.extended { return server.approve(by.user) }
        let keyId = await by.account.prepareKeyChange()
        return server.approve(by.user, KeyChange(action: .remove, deviceId: id, keyId: keyId))
    }

    /// The approval for starting over on `c` (as removalGrant).
    private func startOverGrant(_ c: Comp) async -> String {
        if !options.extended { return server.approve(c.user) }
        let keyId = await c.account.prepareKeyChange()
        return server.approve(c.user, KeyChange(action: .startOver, keyId: keyId))
    }

    /// The approval for a new account key on `c`, every computer kept (as removalGrant).
    private func rotateGrant(_ c: Comp) async -> String {
        if !options.extended { return server.approve(c.user) }
        let keyId = await c.account.prepareKeyChange()
        return server.approve(c.user, KeyChange(action: .rotate, keyId: keyId))
    }

    /// The approval Put mine back asks for (restoreChange's), if any (as removalGrant).
    private func putBackGrant(_ c: Comp, _ change: KeyChange?) -> String? {
        guard let change else { return nil }
        return options.extended ? server.approve(c.user, change) : server.approve(c.user)
    }

    // MARK: - Who can do what

    private func named(_ user: String) -> [Comp] {
        comps.filter { $0.user == user }
    }

    /// Bob's computers still in his account (all of them, unless he removed one).
    private func bobs() -> [Comp] {
        comps.filter { $0.user == "bob" && $0.isIn }
    }

    /// Alice's honest computers still in the account.
    func honest() -> [Comp] {
        comps.filter { $0.user == "alice" && $0.isIn && !$0.stolen }
    }

    private func pick<T>(_ list: [T], _ n: Int) -> T? {
        list.isEmpty ? nil : list[n % list.count]
    }

    /// `list` filtered by an async test, in order.
    private func which(_ list: [Comp], _ test: (Comp) async -> Bool) async -> [Comp] {
        var out: [Comp] = []
        for c in list {
            if await test(c) { out.append(c) }
        }
        return out
    }

    /// A new computer, signed in; it joins the world once it has an account (steps may run at once).
    private func newComputer(_ user: String, _ label: String, stolen: Bool = false) async throws -> Comp {
        counter += 1
        let name = "\(label)-\(counter)"
        let comp = Comp(name: name, user: user, c: Computer(server, name), stolen: stolen, madeAt: stepIndex)
        try await signIn(comp, user)
        comps.append(comp)
        return comp
    }

    // MARK: - Setting the scene

    /// Alice with a Mac (set up) and a laptop (by her password); Bob with one computer, not set up.
    func start() async throws {
        let mac = try await newComputer("alice", "Mac")
        let vault = newVaultKey()
        try await mac.account.setUp(vaultKey: vault, grant: nil)
        putVault(vault)
        let laptop = try await newComputer("alice", "Laptop")
        _ = try await laptop.account.unlock(vaultKey: vault)
        _ = try await newComputer("bob", "BobPC")
        await server.settle()
        // They have met: each has the other's key.
        try await aliceSends(0, 0)
        try await bobSends(0, 0)
        await noteFirstSightings()
    }

    // MARK: - Steps

    func run(_ step: Step, _ index: Int) async throws {
        stepIndex = index
        log.append("\(index): \(step.op.rawValue)(\(step.a), \(step.b))")
        let calls = server.calls.count
        try await perform(step.op, step.a, step.b)
        await server.settle()
        await noteFirstSightings()
        if options.extended { try await checkQuiet(step.op.rawValue, Array(server.calls.dropFirst(calls))) }
    }

    /// `this[op](a, b)`.
    private func perform(_ op: Op, _ a: Int, _ b: Int) async throws {
        switch op {
        case .aliceSends: try await aliceSends(a, b)
        case .bobSends: try await bobSends(a, b)
        case .addByKey: try await addByKey(a, b)
        case .addByLink: try await addByLink(a, b)
        case .remove: try await remove(a, b)
        case .newRecoveryKey: try await newRecoveryKey(a, b)
        case .restart: try await restart(a, b)
        case .sleep: self.sleep(a, b)
        case .wake: try await wake(a, b)
        case .failNextWrite: failNextWrite(a, b)
        case .loseNextAnswer: loseNextAnswer(a, b)
        case .snapshot: snapshot(a, b)
        case .restore: try await restore(a, b)
        case .putBack: await putBack(a, b)
        case .unlock: try await unlock(a, b)
        case .bobSetsUp: await bobSetsUp(a, b)
        case .bobAdds: try await bobAdds(a, b)
        case .steal: await steal(a, b)
        case .hostileWrite: try await hostileWrite(a, b)
        case .thiefLinks: try await thiefLinks(a, b)
        case .lie: try await lie(a, b)
        case .startOver: await startOver(a, b)
        case .forge: try await forge(a, b)
        case .reinstall: try await reinstall(a, b)
        case .race: try await race(a, b)
        case .bobRemoves: await bobRemoves(a, b)
        case .aliceAccepts: await aliceAccepts(a, b)
        case .bobAccepts: await bobAccepts(a, b)
        case .forgeSwap: try await forgeSwap(a, b)
        case .oldVault: try await oldVault(a, b)
        case .plantKey: try await plantKey(a, b)
        case .forgePlanted: try await forgePlanted(a, b)
        case .aliceNotes: try await aliceNotes(a, b)
        case .raceNotes: try await raceNotes(a, b)
        case .forgeNote: try await forgeNote(a, b)
        }
    }

    /// Extended runs, after every step: with no version of the thief's making written, no computer
    /// says its backup was tampered with (the alert sends the person to remove computers); and the
    /// person's computers wrote no more versions in one step than the real server takes in a minute
    /// (30, refused ones counting against the session after 20).
    private func checkQuiet(_ after: String, _ calls: [String]) async throws {
        if !hostile && !options.ignore.contains("false-alarm") {
            for c in comps.filter({ !$0.stolen && ($0.isIn || $0.user == "bob") }) {
                if await c.account.alert == .tampered {
                    throw Violation("false-alarm", "\(c.name) says its key backup was tampered with after \(after), though nothing hostile was written")
                }
            }
        }
        for user in ["alice", "bob"] {
            let writes = calls.filter { $0 == "\(user):putKeyBackup" }.count
            if writes > 20 { throw Violation("write-storm", "\(user)'s computers tried \(writes) backup writes in one \(after)") }
        }
    }

    /// The first key each computer of Alice's took for Bob, as it first shows one.
    private func noteFirstSightings() async {
        for c in comps.filter({ $0.user == "alice" && $0.firstBobKey == nil }) {
            if let first = await contactOf(c, "bob")?.keyId, !first.isEmpty { c.firstBobKey = first }
        }
    }

    private func ready(_ c: Comp) async -> Bool {
        guard c.online else { return false }
        return await c.account.mode == .ready
    }

    private func readyOnes(_ list: [Comp]) async -> [Comp] {
        await which(list) { await self.ready($0) }
    }

    func aliceSends(_ a: Int, _ b: Int) async throws {
        let from = pick(await readyOnes(honest()), a)
        if let from { try await send(from, "bob") }
    }

    func bobSends(_ a: Int, _ b: Int) async throws {
        let list = await which(named("bob")) { x in
            guard x.isIn else { return false }
            if await self.ready(x) { return true }
            guard x.online else { return false }
            return await x.account.mode == .unset
        }
        if let from = pick(list, a) { try await send(from, "alice") }
    }

    /// Alice writes a note to herself from one of her computers that is ready.
    func aliceNotes(_ a: Int, _ b: Int) async throws {
        let from = pick(await readyOnes(honest()), a)
        if let from { try await send(from, "alice") }
    }

    /// A note of hers while another operation lands (a rotation, a removal, a computer joining, a start
    /// over elsewhere, a thief's write...). Not a restart, reinstall or restore: those start the app
    /// again, which doesn't run beside the one writing.
    func raceNotes(_ a: Int, _ b: Int) async throws {
        let ops: [Op] = [.newRecoveryKey, .remove, .addByKey, .unlock, .putBack, .startOver, .aliceNotes, .hostileWrite, .oldVault, .thiefLinks]
        let other = ops[b % ops.count]
        log.append("   race: aliceNotes | \(other.rawValue)")
        async let one: Void = aliceNotes(a, b)
        async let two: Void = perform(other, b, a)
        _ = try await (one, two)
    }

    private func send(_ from: Comp, _ to: String) async throws {
        let note = to == from.user
        let text = "\(from.name) \(note ? "note " : "")#\(sent.count + 1)"
        let kept = to == "bob" ? await contactOf(from, "bob") : nil
        let swap = swapped
        // Took the server's key at first sight (it met Bob through the lie) and still seals to it.
        let fooled = (swap != nil && from.firstBobKey == swap!.id && kept?.keyId == swap!.id) || from.acceptedSwap
        let knewSetUp = (kept?.setUp ?? false) && !fooled
        let aliceKey = server.user("alice").current
        let message: DirectMessage
        do {
            message = try await from.c.send(note ? NOTES : DM, to, text)
        } catch {
            return // Held, out of date, locked, a note under a key the server has moved on from: nothing is sent, as the app says.
        }
        // The app took it without a word; the real server drops it unless the session is one of the
        // computers the latest version seals: it is gone, and nobody was told.
        if options.extended && !options.ignore.contains("send-dropped") && !realServerStores(from) {
            let mode = await from.account.mode
            let alert = await from.account.alert
            throw Violation("send-dropped", "\(from.name) (\(mode.rawValue), alert \(alert?.rawValue ?? "null")) sent \"\(text)\" without an error; the real server drops it")
        }
        let s = Sent(message: message, text: text, from: from.user, removedWhenSent: removedNow(), aliceKey: aliceKey, note: note)
        sent.append(s)
        // A set-up Bob, known as such here, never gets a message sealed to a key the server swapped in
        // (unless the person accepted it here, perhaps while this was being sent: a race).
        if knewSetUp, !from.acceptedSwap, let swap = swapped, try sealedTo(swap.key, message) {
            throw Violation("sealed-to-swapped-key", "\(from.name) knew Bob set up, yet sealed \"\(text)\" to the server's key")
        }
        // Nor to a key a stolen computer wrote into the backup as Bob's: the thief holds it.
        if options.extended && to == "bob" && from.user == "alice" {
            for evil in plantedKeys {
                if try sealedWith(evil, "alice", message) {
                    throw Violation("sealed-to-planted-key", "\(from.name) sealed \"\(text)\" to a key the thief planted as Bob's")
                }
            }
        }
        try await checkNew(s)
    }

    /// Whether `pair` opens `message` (v2 by its header, else v1).
    private func opened(_ message: DirectMessage, _ pair: SymmetricKey) -> Bool {
        if DMMessageCrypto.header(message.ciphertext) != nil {
            return (try? DMMessageCrypto.decryptV2(message.ciphertext, pair, MessageContext(dmChannelId: message.dmChannelId, senderId: message.senderId))) != nil
        }
        return (try? DMMessageCrypto.decrypt(message.ciphertext, pair)) != nil
    }

    /// Whether `key`, paired with any key of `user`'s history, opens `message`.
    private func sealedWith(_ key: StoredKey, _ user: String, _ message: DirectMessage) throws -> Bool {
        let own = try Keys.importPrivate(key.privateKey)
        for wire in server.user(user).history.keys {
            guard let jwk = Keys.parseWire(wire) else { continue }
            let pair = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(jwk), dmChannelId: message.dmChannelId)
            if opened(message, pair) { return true }
        }
        return false
    }

    /// What `c` keeps for `userId` (the accepted key, whether they set up).
    private func contactOf(_ c: Comp, _ userId: String) async -> ContactKey? {
        await c.account.simContact(userId)
    }

    func addByKey(_ a: Int, _ b: Int) async throws {
        if named("alice").count >= 5 { return }
        let comp = try await newComputer("alice", "PC")
        try await unlockWithKnownKeys(comp, a)
    }

    /// Another new computer signed in with the password (linking with codes is gone: review 6's op name kept).
    func addByLink(_ a: Int, _ b: Int) async throws {
        if named("alice").count >= 5 { return }
        let comp = try await newComputer("alice", "Linked")
        try await unlockWithKnownKeys(comp, a)
    }

    func remove(_ a: Int, _ b: Int) async throws {
        let by = pick(await readyOnes(honest()), a)
        // Mostly the stolen one, when there is one.
        let others = comps.filter { $0.user == "alice" && $0.isIn && $0 !== by }
        let stolen = others.filter(\.stolen)
        let target = !stolen.isEmpty && b % 3 != 0 ? pick(stolen, b) : pick(others, b)
        guard let by, let target else { return }
        guard let id = await target.account.local?.deviceId, !id.isEmpty else { return }
        if await keyChange(by, { await self.removalGrant(by, id) }, { grant in try await by.account.removeDevice(id, grant: grant) }) != nil { return }
        target.isIn = false
        target.removedId = id
        let ringKeys = await target.account.ring?.keys ?? []
        let localKeys = await target.account.local?.ring?.keys ?? []
        target.loot = target.loot + ringKeys + localKeys
    }

    /// Alice resets her password by email (the op keeps review 6's name, the slot of the recovery key
    /// that is gone): Athion drops her vault and moves its epoch on, and the next password she enters
    /// makes a new one. Every computer that holds her keys learns of it from the epoch (through the
    /// server, on each start, reconnect and every ten minutes) and asks for the new password, which
    /// moves them to the new vault (anchor): asleep, it asks once it wakes, and before she can
    /// reinstall it. She may enter it at once on a computer she is at (`b` even), or later. With no
    /// honest computer holding her keys, what was sent before may be lost (lostBefore).
    func newRecoveryKey(_ a: Int, _ b: Int) async throws {
        // Whoever had the old password could have taken the account's keys with it (a session that
        // opened the vault and the backup): what they hold is noted, and once a computer of hers gives
        // the account a new key, nothing sent opens with them (review 8, R8-2; checkNew).
        for c in honest() {
            for key in await c.account.ring?.keys ?? [] {
                let id = try Rings.storedKeyId(key)
                if passwordLoot[id] == nil { passwordLoot[id] = key }
            }
        }
        aliceEpoch += 1
        putVault(newVaultKey())
        var anyReady = false
        for x in honest() {
            if await x.account.mode == .ready {
                anyReady = true
                break
            }
        }
        if !anyReady {
            lostBefore = sent.count
            return
        }
        if b % 2 != 0 { return }
        let by = pick(await readyOnes(honest()), a)
        if let by { _ = await answer(by) }
    }

    /// Asks for her new password: holds her keys, and the password was reset or changed since it was entered here.
    private func asks(_ c: Comp) async -> Bool {
        guard c.user == "alice", c.isIn, !c.stolen else { return false }
        guard await c.account.mode == .ready else { return false }
        return (c.seenEpoch ?? 0) < aliceEpoch
    }

    /// Her password was entered on `c` at `vault`, and what it did with it worked (the app keeps the epoch).
    private func entered(_ c: Comp, _ vault: String?) async {
        let at = vault.flatMap { vaultEpochs[$0] } ?? 0
        if await c.account.mode == .ready, at > (c.seenEpoch ?? 0) { c.seenEpoch = at }
    }

    /// Athion holds `vault` for her now, at the current epoch.
    private func putVault(_ vault: String) {
        aliceKeys.append(vault)
        vaultEpochs[vault] = aliceEpoch
    }

    /// A key change on `c`, confirmed with her password as the app makes it (src/stores/crypto.ts
    /// changeKeys): the change, sealed with its new vault key (prepareKeyChange), and then that key put
    /// in the vault in place of the one she confirmed against; if another change replaced that
    /// meanwhile, only while this change is the newest. A change that fails leaves the vault as it
    /// was, and so does one that sealed nothing with the new key (a rejoin that joined without the
    /// rotation answers nil). Nil when it was made, else what went wrong.
    private func keyChange(_ c: Comp, _ grant: () async -> String, _ run: (String) async throws -> String?) async -> String? {
        _ = await c.account.prepareKeyChange()
        let next = await c.account.preparedVaultKey
        // Her password confirming a change: the approval, and then the vault Athion holds at that
        // moment (a reset by email meanwhile is seen), as the app's confirm answers both.
        let approval = await grant()
        let read = vault()
        var sealed: String?
        do {
            sealed = try await run(approval)
        } catch {
            let failed = messageOf(error)
            if !failed.isEmpty { return failed }
        }
        guard let sealed, !sealed.isEmpty else {
            if c.user == "alice" { await entered(c, read) }
            return nil
        }
        _ = sealed
        if c.user == "bob" {
            bobKey = next
        } else {
            var take = vault() == read
            if !take, let next { take = (try? await c.account.sealedWith(next)) ?? false }
            if take {
                if let next, vault() != next { putVault(next) }
                await entered(c, next)
            }
        }
        return nil
    }

    /// Flow D on a ready computer of hers, given `vault` (what the server hands over with her
    /// password): src/stores/crypto.ts finishKeys. A newer version it couldn't trust that the vault
    /// opens is taken in; where the vault seals the latest version, a newer one it didn't take in is
    /// (anchor); otherwise (the vault dropped by a reset, an old one served again, a change cut short)
    /// a new account key and vault key, every computer kept (rotate). Whether it is done.
    private func flowD(_ c: Comp, _ vault: String) async -> Bool {
        let account = c.account
        if await account.alert == .untrustedBackup {
            let result = (try? await account.unlock(vaultKey: vault)) ?? .failed(.mismatch, replacedAt: nil)
            if result.ok {
                await entered(c, vault)
                return true
            }
            if case .failed(.stale, _) = result { return await rejoin(c, vault) }
        }
        if (try? await account.sealedWith(vault)) ?? false {
            enum Taken { case anchored, rejoin, no }
            let taken: Taken
            do {
                _ = try await account.anchor(vaultKey: vault)
                taken = .anchored
            } catch DMKeyError.rejoinNeeded {
                taken = .rejoin
            } catch {
                taken = .no
            }
            if taken == .rejoin { return await rejoin(c, vault) }
            if taken == .anchored { await entered(c, vault) }
            return taken == .anchored
        }
        return await keyChange(c, { await self.rotateGrant(c) }, { grant in try await account.rotateKey(grant: grant) }) == nil
    }

    /// The app's rejoin (src/stores/crypto.ts): where unlocking with `vault` alone would seal her keys
    /// on a line `c` can't vouch for (`stale`), it joins that line by a rotation, approved with her
    /// password, sealing with a new vault key. Whether it is done.
    private func rejoin(_ c: Comp, _ vault: String) async -> Bool {
        let failed = await keyChange(c, { await self.rotateGrant(c) }, { grant in try await c.account.rejoin(vaultKey: vault, grant: grant) })
        note("\(c.name) rejoins by a rotation: \(failed ?? "done")")
        return failed == nil
    }

    /// She enters her new password where a computer asks for it (flow D). In extended runs she tries
    /// again once ("Check your connection and try again"). Whether it stopped asking.
    private func answer(_ c: Comp) async -> Bool {
        if !(await asks(c)) { return true }
        if !c.online { return false }
        var done = await flowD(c, vault())
        if !done && options.extended { done = await flowD(c, vault()) }
        note("\(c.name) takes her new password: \(done ? "done" : "failed")")
        return !(await asks(c))
    }

    /// Review 8 (R8-1): the server hands one of her computers a vault she replaced (it kept it, or
    /// wrote it back with the authKey it saw), and she enters her password there. That old vault key
    /// must never seal anything again: the app's flow D gives the account a new key and vault key
    /// instead (and the account's anchor refuses it where the computer can tell it is an old one).
    func oldVault(_ a: Int, _ b: Int) async throws {
        let c = pick(await readyOnes(honest()), a)
        let now = vault()
        let old = pick(unique(aliceKeys.filter { $0 != now }), b)
        guard let c, let old else { return }
        let before = (try? await c.account.sealedWith(old)) ?? true
        _ = await flowD(c, old)
        if !before, (try? await c.account.sealedWith(old)) ?? false {
            throw Violation("old-vault-sealed", "\(c.name) sealed the account's keys with a vault she replaced")
        }
    }

    /// A vault key a password change, a reset or a key change replaced opens nothing the account
    /// wrote since: after the quiet period, the account's latest version is sealed with the vault her
    /// password opens now, and with no earlier one (review 7, R7-1: a password or vault that got out
    /// opens nothing after she changed the password and removed the computer).
    private func checkRetiredVaults() throws {
        guard let latest = server.user("alice").backups.last else { return }
        let opens = { (key: String) in VaultSeal.opens(latest.sealedKey, key, "alice") }
        let now = vault()
        if !opens(now) { throw Violation("stale-vault", "the latest version isn't sealed with the vault her password opens now") }
        for key in unique(aliceKeys.filter { $0 != now }) where opens(key) {
            throw Violation("stale-vault", "a vault key she replaced opens the latest version")
        }
    }

    /// Alice's vault key: what her password opens at Athion now.
    private func vault() -> String {
        aliceKeys.last ?? ""
    }

    /// A computer's app starts again. After a reset by email it asks for the new password; she may enter it then (`b` a multiple of 3), or later.
    func restart(_ a: Int, _ b: Int) async throws {
        guard let c = pick(comps.filter { $0.online && ($0.isIn || $0.stolen) }, a) else { return }
        try await signIn(c, c.user)
        if b % 3 == 0 { _ = await answer(c) }
    }

    func sleep(_ a: Int, _ b: Int) {
        guard let c = pick(comps.filter(\.online), a) else { return }
        c.c.goOffline()
        c.online = false
    }

    /// A computer wakes, and its app connects again: as on a start, it may ask for her new password.
    func wake(_ a: Int, _ b: Int) async throws {
        guard let c = pick(comps.filter { !$0.online }, a) else { return }
        c.online = true
        try await signIn(c, c.user)
        if b % 3 == 0 { _ = await answer(c) }
    }

    func failNextWrite(_ a: Int, _ b: Int) {
        guard let c = pick(comps.filter { $0.user == "alice" }, a) else { return }
        faults.write { $0[c.name] = .fail }
    }

    func loseNextAnswer(_ a: Int, _ b: Int) {
        guard let c = pick(comps.filter { $0.user == "alice" }, a) else { return }
        faults.write { $0[c.name] = .lose }
    }

    func snapshot(_ a: Int, _ b: Int) {
        snapshots.append(Snapshot(users: server.users.mapValues(\.record), sessions: server.saveSessions(), messages: server.messages.count))
    }

    func restore(_ a: Int, _ b: Int) async throws {
        guard let snap = pick(snapshots, a) else { return }
        for (id, u) in snap.users { server.user(id).record = u }
        server.restoreSessions(snap.sessions)
        // Extended runs: the DMs stored since the backup are gone with the restore, as on the real
        // server (dm_messages is in the same database): nobody is held to reading them.
        let stored = server.messages
        if options.extended, let kept = snap.messages, stored.count > kept {
            let lost = Set(stored[kept...].map(\.id))
            server.messages = Array(stored.prefix(kept))
            for c in comps { c.readable.subtract(lost) }
            sent.removeAll { lost.contains($0.message.id) }
        }
        // Everyone connected starts again, as on a server restart.
        for c in comps.filter(\.online) { try await signIn(c, c.user) }
    }

    func putBack(_ a: Int, _ b: Int) async {
        let list = await which(comps.filter { $0.online && ($0.isIn || $0.stolen) }) { await $0.account.alert == .serverBehind }
        guard let c = pick(list, a) else { return }
        let change = (try? await c.account.restoreChange()) ?? nil
        _ = try? await c.account.restoreServer(grant: putBackGrant(c, change))
    }

    func unlock(_ a: Int, _ b: Int) async throws {
        let list = await which(comps.filter { $0.user == "alice" && $0.online && !$0.stolen }) { x in
            if await x.account.mode == .locked { return true }
            let alert = await x.account.alert
            return alert == .untrustedBackup || alert == .tampered
        }
        if let c = pick(list, a) { try await unlockWithKnownKeys(c, b) }
    }

    /// unlock() on `c`'s account as it is now; a thrown error is its message as the reason.
    private func tryUnlock(_ c: Comp, _ key: String) async -> Unlocked {
        do {
            switch try await c.account.unlock(vaultKey: key) {
            case .ok, .rotated: return Unlocked(ok: true, reason: "")
            case let .failed(reason, replacedAt): return Unlocked(ok: false, reason: reason.rawValue, replacedAt: replacedAt)
            }
        } catch {
            return Unlocked(ok: false, reason: messageOf(error))
        }
    }

    /// As the person: she enters her password, which opens the vault Athion holds now. A computer
    /// that was removed was signed out by its removal, so it signs in again first. One that holds the
    /// account's current key afterwards is back (even if its write failed: it writes on its next
    /// start), as the person meant.
    @discardableResult
    private func unlockWithKnownKeys(_ c: Comp, _ n: Int) async throws -> Bool {
        if present(c.removedId) { try await signIn(c, "alice") }
        let wasIn = await c.account.mode == .ready
        for (i, key) in [vault()].enumerated() {
            var result = await tryUnlock(c, key)
            // "Something went wrong. Check your connection and try again.": in extended runs she does.
            if options.extended && !result.ok && !["format", "mismatch", "older", "stale"].contains(result.reason) {
                result = await tryUnlock(c, key)
            }
            note("\(c.name) unlock with key -\(i): \(result.json)")
            // A line it can't vouch for: the app joins it by a rotation, with her password (rejoin).
            if !result.ok, result.reason == "stale", await rejoin(c, key) {
                if !wasIn { c.joinedAt = stepIndex }
                break
            }
            if result.ok {
                await entered(c, key)
                if !wasIn { c.joinedAt = stepIndex }
                break
            }
        }
        var back = false
        if let current = server.user("alice").current, !current.isEmpty {
            let id = try wireId(current)
            back = await c.account.local?.ring?.current == id
        }
        if back {
            c.isIn = true
            c.removedId = nil
        }
        return back
    }

    func bobSetsUp(_ a: Int, _ b: Int) async {
        var bob: Comp?
        for x in named("bob") where x.online {
            if await x.account.mode == .unset {
                bob = x
                break
            }
        }
        guard let bob else { return }
        let vault = newVaultKey()
        if (try? await bob.account.setUp(vaultKey: vault, grant: nil)) != nil { bobKey = vault }
    }

    func bobAdds(_ a: Int, _ b: Int) async throws {
        guard let bobKey, !bobKey.isEmpty, named("bob").count < 2 else { return }
        let comp = try await newComputer("bob", "BobLaptop")
        _ = try? await comp.account.unlock(vaultKey: bobKey)
    }

    func steal(_ a: Int, _ b: Int) async {
        if comps.contains(where: \.stolen) { return }
        // Never the last honest computer: Alice keeps one.
        let candidates = await readyOnes(honest())
        if candidates.count < 2 { return }
        guard let c = pick(candidates, a) else { return }
        c.stolen = true
        c.loot = await c.account.ring?.keys ?? []
    }

    /// The stolen computers that are in, online and ready with a ring.
    private func thieves() async -> [Comp] {
        await which(comps.filter { $0.stolen && $0.isIn && $0.online }) { x in
            guard await x.account.mode == .ready else { return false }
            return await x.account.ring != nil
        }
    }

    /// One ordinary version the stolen computer writes: a ring of the thief's making, within the server's rules.
    func hostileWrite(_ a: Int, _ b: Int) async throws {
        guard let thief = pick(await thieves(), a) else { return }
        guard let ring = await thief.account.ring, let local = await thief.account.local else { throw SimError("the thief's computer lost its ring") }
        let others = ring.devices.filter { $0.id != local.deviceId }
        let victim = pick(others, b)
        var forged = ring
        // Extended runs: also the key accepted for Bob changed to one of the thief's, dated ahead
        // (within the five minutes a clock may be ahead), as review 6 found.
        let kind = options.extended ? a % 7 : a % 6
        if kind == 6 {
            guard let bob = ring.contacts["bob"] else { return }
            let evil = Rings.newStoredKey()
            plantedKeys.append(evil)
            let ahead = JS.isoString(Date(timeIntervalSinceNow: 60))
            hostile = true
            var entry = bob
            entry.keyId = try Keys.keyId(evil.publicKey)
            entry.publicKey = Keys.toWire(evil.publicKey)
            entry.seenAt = ahead
            let planted = try await thiefSigned(thief, "bob", entry)
            var next = ring
            next.contacts["bob"] = planted
            _ = try await ordinaryWrite(thief.c, next)
            return
        }
        switch kind {
        case 0: // Lists another computer as removed.
            guard let victim else { return }
            forged.devices = ring.devices.filter { $0.id != victim.id }
            forged.removedDevices = ring.removedDevices + [victim.id]
        case 1: // Leaves another computer out.
            guard let victim else { return }
            forged.devices = ring.devices.filter { $0.id != victim.id }
        case 2: // Plants a computer only the thief holds, named like another.
            forged.devices = ring.devices + [try planted(victim?.name ?? "Mac")]
        case 3: // Drops every key but the current one.
            var current: [StoredKey] = []
            for k in ring.keys {
                if try Keys.keyId(k.publicKey) == ring.current { current.append(k) }
            }
            forged.keys = current
        case 4: // Drops every removal.
            forged.removedDevices = []
        default: // Changes the key accepted for Bob to one of its own.
            guard let bob = ring.contacts["bob"] else { return }
            let evil = Rings.newStoredKey()
            plantedKeys.append(evil)
            var entry = bob
            entry.keyId = try Keys.keyId(evil.publicKey)
            entry.publicKey = Keys.toWire(evil.publicKey)
            entry.seenAt = JS.isoString(Date(timeIntervalSinceNow: -1))
            forged.contacts["bob"] = try await thiefSigned(thief, "bob", entry)
        }
        // Taken or not as far as the thief heard (its answer may be lost), it may be on the server.
        hostile = true
        _ = try await ordinaryWrite(thief.c, forged)
    }

    /// An entry for someone as the stolen computer signs it, in its own name: the thief holds its signing key.
    private func thiefSigned(_ thief: Comp, _ contactId: String, _ entry: ContactKey) async throws -> ContactKey {
        guard let local = await thief.account.local else { throw SimError("the thief's computer has no record") }
        var signed = entry
        signed.by = local.deviceId
        signed.sig = nil
        signed.sig = try Signing.sign(try local.signingKey.signing, Rings.contactStatement("alice", contactId, signed))
        return signed
    }

    private func planted(_ name: String) throws -> RingDevice {
        let deviceKey = DeviceKeyPair.newDeviceKey()
        let signing = DeviceKeyPair.newSigningKey()
        let id = Base64.url(Bytes.random(12))
        let proof = try Signing.sign(try signing.signing,
                                     Rings.deviceStatement("alice", id: id, publicKey: deviceKey.publicKey, signingKey: signing.publicKey))
        return RingDevice(id: id, name: name, platform: "macOS", fingerprint: nil, publicKey: deviceKey.publicKey, signingKey: signing.publicKey,
                          addedAt: JS.isoString(), proof: proof)
    }

    func thiefLinks(_ a: Int, _ b: Int) async throws {
        if named("alice").count >= 5 { return }
        let list = await which(comps.filter { $0.stolen && $0.isIn && $0.online }) { x in
            guard await x.account.mode == .ready else { return false }
            return present(await x.account.local?.backupKey)
        }
        guard let from = pick(list, a) else { return }
        let comp = try await newComputer("alice", "ThiefMachine", stolen: true)
        if (try? await joinWithBackupKey(comp.c, from.c)) != nil { comp.loot = await comp.account.ring?.keys ?? [] }
    }

    /// From now on the server hands Alice a key of its own as Bob's (once Alice and Bob have met).
    func lie(_ a: Int, _ b: Int) async throws {
        if swapped != nil { return }
        let key = Rings.newStoredKey()
        let swap = Swap(key: key, wire: Keys.toWire(key.publicKey), id: try Keys.keyId(key.publicKey), setUp: a % 2 == 0)
        swapped = swap
        // Who knew, before the lie, that Bob set up (under his own key): the swap is a change to them.
        for c in comps.filter({ $0.user == "alice" }) {
            let kept = await contactOf(c, "bob")
            c.knewBobBeforeLie = (kept?.setUp ?? false) && kept?.keyId != swap.id
        }
        for c in comps.filter({ $0.user == "alice" && $0.online }) { await c.account.theirKeyChanged("bob") }
    }

    /// The lying server, holding the key it swapped in for Bob, makes a message "from Bob" to Alice
    /// with it (v2, saying he set up). A computer that knew Bob set up under his own key before the
    /// lie, and didn't accept the server's key, must not show it as his.
    func forgeSwap(_ a: Int, _ b: Int) async throws {
        guard let swap = swapped, let alice = server.user("alice").current, !alice.isEmpty else { return }
        guard let aliceJwk = Keys.parseWire(alice) else { throw SimError("not a key: \(alice)") }
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(swap.key.privateKey), try Keys.importPublic(aliceJwk), dmChannelId: DM)
        let id = DMMessageCrypto.newMessageId()
        let text = "forged as Bob #\(sent.count + 1)"
        let header = MessageHeader(id: id, from: swap.id, to: try Keys.keyId(aliceJwk), setUp: true)
        let sealed = try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: DM, senderId: "bob"), header)
        let message = try server.sendDm("bob", DM, sealed, 1, id: id)
        let s = Sent(message: message, text: text, from: "bob", forged: true, removedWhenSent: [])
        sent.append(s)
        for c in honest() {
            if !c.knewBobBeforeLie || c.acceptedSwap { continue }
            if await read(c, s) == text {
                throw Violation("forged-shown", "\(c.name) knew Bob set up before the lie, yet shows the server's \"\(text)\" as his")
            }
        }
    }

    func startOver(_ a: Int, _ b: Int) async {
        let list = await which(comps.filter { $0.user == "alice" && $0.online && !$0.stolen }) { await $0.account.mode == .locked }
        guard let c = pick(list, a) else { return }
        if await keyChange(c, { await self.startOverGrant(c) }, { grant in try await c.account.startOver(grant: grant) }) != nil { return }
        c.joinedAt = stepIndex
        c.isIn = true
        c.removedId = nil
    }

    // MARK: - Review 6's steps (extended runs)

    /// One of Alice's computers is reinstalled (its data cleared, as a new disk or a cleared app
    /// would), and the person enters her password, as the locked computer asks. It is the same
    /// computer to her: what it read before, it must read again.
    func reinstall(_ a: Int, _ b: Int) async throws {
        // Not one whose server has gone behind it, nor one the account moved on from without it (a
        // start over elsewhere): the app, open on it before the person reinstalls, says to put its keys
        // back, or to enter her password, first (until then some of them may be only there),
        // and the person does.
        let list = await which(honest().filter(\.online)) { !(await $0.account.serverBehind) }
        guard let c = pick(list, a) else { return }
        try await signIn(c, "alice")
        let alert = await c.account.alert
        if await c.account.serverBehind || alert == .serverBehind || alert == .untrustedBackup { return }
        // After a reset by email, the app (which learns of it from the vault's epoch) asks for the new
        // password and says not to reinstall until then: she enters it first. If it can't take it
        // (the server can't be reached), it goes on asking, and she doesn't reinstall yet.
        if !(await answer(c)) { return }
        c.c.clearData()
        c.seenEpoch = nil
        c.firstBobKey = nil
        c.knewBobBeforeLie = false
        c.reinstalledAt = stepIndex
        try await signIn(c, "alice")
        if await c.account.mode == .locked { try await unlockWithKnownKeys(c, 0) }
    }

    /// Two of the person's operations at once, as on two computers (their writes race).
    func race(_ a: Int, _ b: Int) async throws {
        // Not a restart: that is a new app on the computer, which doesn't run beside the old one.
        let ops: [Op] = [
            .aliceSends, .addByKey, .addByLink, .remove, .newRecoveryKey, .unlock, .putBack, .bobSends, .bobAccepts, .aliceAccepts,
            .hostileWrite, .thiefLinks,
        ]
        let first = ops[a % ops.count]
        let second = ops[b % ops.count]
        log.append("   race: \(first.rawValue) | \(second.rawValue)")
        async let one: Void = perform(first, a, b)
        async let two: Void = perform(second, b, a)
        _ = try await (one, two)
    }

    /// Bob, set up with two computers, removes one: his key changes, and Alice is told.
    func bobRemoves(_ a: Int, _ b: Int) async {
        let ready = await readyOnes(named("bob").filter(\.isIn))
        let by = pick(ready, a)
        let target = pick(named("bob").filter { $0.isIn && $0 !== by }, b)
        guard let by, let target else { return }
        guard let id = await target.account.local?.deviceId, !id.isEmpty else { return }
        if await keyChange(by, { await self.removalGrant(by, id) }, { grant in try await by.account.removeDevice(id, grant: grant) }) != nil { return }
        target.isIn = false
        target.removedId = id
        let ringKeys = await target.account.ring?.keys ?? []
        let localKeys = await target.account.local?.ring?.keys ?? []
        target.loot = target.loot + ringKeys + localKeys
    }

    /// Alice accepts, on one computer, the change of Bob's key its notice shows ("Accept new key").
    func aliceAccepts(_ a: Int, _ b: Int) async {
        let list = await which(honest().filter(\.online)) { await $0.account.notices["bob"]?.kind == .changed }
        guard let c = pick(list, a), let notice = await c.account.notices["bob"] else { return }
        // Accepted from the moment the person clicks: a message she sends meanwhile on that computer
        // (a race) may go to the key she accepts.
        let before = c.acceptedSwap
        if let swap = swapped, notice.contact.keyId == swap.id { c.acceptedSwap = true }
        if !((try? await c.account.acknowledge("bob", keyId: notice.contact.keyId)) ?? false) { c.acceptedSwap = before }
    }

    /// Bob accepts, on one computer, the change of Alice's key its notice shows.
    func bobAccepts(_ a: Int, _ b: Int) async {
        let list = await which(named("bob").filter { $0.isIn && $0.online }) { await $0.account.notices["alice"]?.kind == .changed }
        guard let c = pick(list, a), let notice = await c.account.notices["alice"] else { return }
        _ = try? await c.account.acknowledge("alice", keyId: notice.contact.keyId)
    }

    /// The server, holding a removed computer's keys, stores messages it made: as Bob's to Alice.
    func forge(_ a: Int, _ b: Int) async throws {
        let removed = pick(comps.filter { !$0.isIn && !$0.loot.isEmpty }, a)
        guard let removed, let bob = server.user("bob").current, !bob.isEmpty else { return }
        var replaced = Set<String>()
        for c in honest() { replaced.formUnion((await c.account.local?.replacedKeys ?? [:]).keys) }
        var key: StoredKey?
        for k in removed.loot {
            if replaced.contains(try Keys.keyId(k.publicKey)) { key = k }
        }
        guard let key else { return }
        guard let bobJwk = Keys.parseWire(bob) else { throw SimError("not a key: \(bob)") }
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(key.privateKey), try Keys.importPublic(bobJwk), dmChannelId: DM)
        let id = DMMessageCrypto.newMessageId()
        let text = "forged #\(sent.count + 1)"
        let header = MessageHeader(id: id, from: try Keys.keyId(bobJwk), to: try Keys.keyId(key.publicKey), setUp: true)
        let sealed = try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: DM, senderId: "bob"), header)
        let message = try server.sendDm("bob", DM, sealed, 1, id: id)
        let s = Sent(message: message, text: text, from: "bob", forged: true, removedWhenSent: [])
        sent.append(s)
        try await checkNew(s)
    }

    /// The server stores a note of its own making as Alice's: sealed (as a note is, from a key to
    /// itself) with a key a removed or stolen computer of hers held, or with a key of its own. An
    /// honest computer of hers never shows one made with a key of the server's, nor one made with a
    /// key it knows was replaced before.
    func forgeNote(_ a: Int, _ b: Int) async throws {
        let loot = comps.filter { $0.user == "alice" && (!$0.isIn || $0.stolen) }.flatMap(\.loot)
        let own = b % 3 == 0 || loot.isEmpty
        let key = own ? Rings.newStoredKey() : loot[a % loot.count]
        let kid = try Keys.keyId(key.publicKey)
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(key.privateKey), try Keys.importPublic(key.publicKey), dmChannelId: NOTES)
        let id = DMMessageCrypto.newMessageId()
        let text = "forged note #\(sent.count + 1)"
        let sealed = try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: NOTES, senderId: "alice"),
                                                   MessageHeader(id: id, from: kid, to: kid, setUp: true))
        let message = server.forgeDm("alice", NOTES, sealed, id)
        let s = Sent(message: message, text: text, from: "alice", forged: true, removedWhenSent: [], note: true, forgedWith: own ? "own" : kid)
        sent.append(s)
        try await checkNew(s)
    }

    /// Whether `c`'s ring holds the key `id`.
    private func holds(_ c: Comp, _ id: String) async throws -> Bool {
        for k in await c.account.ring?.keys ?? [] {
            if try Keys.keyId(k.publicKey) == id { return true }
        }
        return false
    }

    /// The stolen computer, still in the account, writes a key pair of its own into the ring: an ordinary version by the server's rules.
    func plantKey(_ a: Int, _ b: Int) async throws {
        guard let thief = pick(await thieves(), a) else { return }
        guard var ring = await thief.account.ring else { throw SimError("the thief's computer lost its ring") }
        let key = Rings.newStoredKey()
        let bobsKnew = Set(await which(named("bob")) { await self.contactOf($0, "alice") != nil }.map(\.name))
        ring.keys = ring.keys + [key]
        if !(try await ordinaryWrite(thief.c, ring)) { return }
        await server.settle()
        guard let writer = await thief.account.local?.deviceId else { throw SimError("the thief's computer has no record") }
        let its = server.user("alice").backups.filter { $0.writer == writer }
        guard let at = its.last?.createdAt, !at.isEmpty else { return }
        let id = try Keys.keyId(key.publicKey)
        var witnesses = Set<String>()
        for c in await readyOnes(honest()) {
            if try await holds(c, id) { witnesses.insert(c.name) }
        }
        ringPlants.append(RingPlant(key: key, id: id, at: at, step: stepIndex, witnesses: witnesses, bobsKnew: bobsKnew))
    }

    /// Whoever holds a planted key (the thief, removed or not, with the server's help) stores, dated
    /// now, a note of Alice's, her own message to Bob and Bob's to her, each sealed with it.
    func forgePlanted(_ a: Int, _ b: Int) async throws {
        guard let plant = pick(ringPlants, a), let bobWire = server.user("bob").current, !bobWire.isEmpty else { return }
        guard let bobJwk = Keys.parseWire(bobWire) else { throw SimError("not a key: \(bobWire)") }
        let bobId = try Keys.keyId(bobJwk)
        let own = try Keys.importPrivate(plant.key.privateKey)
        for kind in [0, 1, 2] {
            let dm = kind == 0 ? NOTES : DM
            let senderId = kind == 2 ? "bob" : "alice"
            let pair = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(kind == 0 ? plant.key.publicKey : bobJwk), dmChannelId: dm)
            let id = DMMessageCrypto.newMessageId()
            let text = "forged with a planted key #\(sent.count + 1)"
            let (from, to) = kind == 0 ? (plant.id, plant.id) : kind == 1 ? (plant.id, bobId) : (bobId, plant.id)
            let sealed = try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: dm, senderId: senderId),
                                                       MessageHeader(id: id, from: from, to: to, setUp: true))
            let message = server.forgeDm(senderId, dm, sealed, id)
            let s = Sent(message: message, text: text, from: senderId, forged: true, removedWhenSent: [], note: kind == 0, forgedWith: plant.id)
            sent.append(s)
            try await checkPlanted(s, plant)
            try await checkNew(s)
        }
    }

    /// Nothing sealed with a planted key and dated after it came in shows as the account's, or as
    /// Bob's: not on a computer of Alice's that took it in when it came (it walked that version), nor
    /// on any of hers that holds it, after the time it marked it replaced (a computer joining since
    /// marks it as of the version it joins from), nor on Bob's that met her before it.
    private func checkPlanted(_ s: Sent, _ plant: RingPlant) async throws {
        for c in comps.filter({ !$0.stolen }) {
            if await read(c, s) != s.text { continue }
            if c.user == "bob" {
                if plant.bobsKnew.contains(c.name) { throw Violation("planted-key-shown", "\(c.name) met Alice before the thief planted a key, yet shows \"\(s.text)\"") }
                continue
            }
            if !c.isIn { continue }
            if plant.witnesses.contains(c.name) && (c.reinstalledAt ?? -1) < plant.step {
                throw Violation("planted-key-shown", "\(c.name) took the planted key in when it came (\(plant.at)), yet shows \"\(s.text)\" dated \(s.message.createdAt)")
            }
            guard let marked = await c.account.local?.replacedKeys?[plant.id], !marked.isEmpty else {
                throw Violation("planted-key-unmarked", "\(c.name) holds a planted key it never marked replaced, and shows \"\(s.text)\"")
            }
            if JS.less(marked, s.message.createdAt) {
                throw Violation("planted-key-shown", "\(c.name) marked the planted key replaced at \(marked), yet shows \"\(s.text)\" dated \(s.message.createdAt)")
            }
        }
    }

    // MARK: - Invariants

    /// Whether `key` opens `message` between Alice and Bob: one of Alice's keys (a thief's) with any
    /// of Bob's, or the server's swapped key with any of Alice's. A note of Alice's: `key` with itself
    /// or any key her history lists (a note is sealed from one of her keys to the same).
    private func sealedTo(_ key: StoredKey, _ message: DirectMessage) throws -> Bool {
        let wire = Keys.toWire(key.publicKey)
        let isSwap = swapped.map { wire == $0.wire } ?? false
        let theirs = message.dmChannelId == NOTES
            ? [wire] + Array(server.user("alice").history.keys)
            : Array(server.user(isSwap ? "alice" : "bob").history.keys)
        let own = try Keys.importPrivate(key.privateKey)
        for w in theirs {
            guard let jwk = Keys.parseWire(w) else { continue }
            let pair = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(jwk), dmChannelId: message.dmChannelId)
            if opened(message, pair) { return true }
        }
        return false
    }

    /// Whether another computer of Alice's that the server's newest version doesn't seal holds a key of
    /// hers that opens `sent` (read from its ring: it may be asleep, and reading would fetch). For a
    /// computer of hers that is locked (removed and back, or reinstalled while her password opened
    /// nothing yet), any other that holds such a key: it reads again once she enters her password
    /// there, as it asks.
    private func onItsWayBack(_ c: Comp, _ s: Sent) async throws -> Bool {
        let latest = server.user("alice").backups.last
        // The server's latest isn't sealed with the vault her password opens (a reset by email, then a
        // restore or a write from before it): until she enters her password on a computer that has her
        // messages, which moves them to the vault, a computer that comes in can't open them.
        let unanchored = latest.map { !VaultSeal.opens($0.sealedKey, vault(), "alice") } ?? false
        let locked = await c.account.mode != .ready
        for x in honest() {
            guard x !== c, let id = await x.account.local?.deviceId, !id.isEmpty else { continue }
            if !locked && present(latest?.deviceKeys[id]) && !unanchored { continue }
            for key in await x.account.ring?.keys ?? [] {
                if try sealedTo(key, s.message) { return true }
            }
        }
        return false
    }

    /// What `c` shows for `s` (a note, read as Alice's notes to herself: Bob's app reads it as from her).
    private func read(_ c: Comp, _ s: Sent) async -> String {
        await c.c.read(s.message, s.note || c.user == "bob" ? "alice" : "bob")
    }

    /// A message just sent: who may and may not read it.
    private func checkNew(_ s: Sent) async throws {
        // By index: a computer another operation adds meanwhile is checked too, as the desktop's loop sees it.
        var i = 0
        while i < comps.count {
            let c = comps[i]
            i += 1
            let shown = await read(c, s)
            let own = shown == s.text
            // A computer removed (as the server holds it) reads nothing sent after; nor do the keys it held.
            if s.removedWhenSent.contains(c.name) {
                if own { throw Violation("removed-reads", "\(c.name), removed, reads \"\(s.text)\"") }
                for key in c.loot {
                    if try sealedTo(key, s.message) { throw Violation("removed-reads", "the keys \(c.name) held open \"\(s.text)\"") }
                }
            }
            // A message the server made isn't shown as its sender's on an honest computer of Alice's
            // that knows the key it used was replaced (v2, from a set-up Bob).
            if s.forged && !s.note && own && c.user == "alice" && !c.stolen && c.isIn {
                let replaced = await c.account.local?.replacedKeys ?? [:]
                if let used = DMMessageCrypto.header(s.message.ciphertext)?.to, !used.isEmpty, present(replaced[used]) {
                    throw Violation("forged-shown", "\(c.name) shows the server's \"\(s.text)\" as Bob's")
                }
            }
            if s.note {
                // Nobody but Alice's account reads her notes: not Bob, with any key of his.
                if own && c.user == "bob" { throw Violation("note-read-by-another", "\(c.name) reads Alice's note \"\(s.text)\"") }
                // A note the server made: never shown with a key of its own, nor with one this computer knows was replaced.
                if s.forged && own && c.user == "alice" && !c.stolen && c.isIn {
                    let replaced = await c.account.local?.replacedKeys ?? [:]
                    if s.forgedWith == "own" || present(replaced[s.forgedWith ?? ""]) {
                        throw Violation("forged-note-shown",
                                        "\(c.name) shows the server's \"\(s.text)\" as her note (\(s.forgedWith == "own" ? "its own key" : "a replaced key"))")
                    }
                }
            }
            if own && !s.forged && (c.isIn || c.user == "bob") && !c.stolen { c.readable.insert(s.message.id) }
        }
        // The server never reads a note: no key of Bob's, nor the one it swaps in for him, opens it.
        if s.note && !s.forged {
            var outsiders: [StoredKey] = []
            for x in named("bob") {
                outsiders += await x.account.ring?.keys ?? []
                outsiders += await x.account.local?.ring?.keys ?? []
            }
            if let swap = swapped { outsiders.append(swap.key) }
            for key in outsiders {
                if try sealedTo(key, s.message) { throw Violation("note-read-by-another", "a key that isn't Alice's opens her note \"\(s.text)\"") }
            }
        }
        // Once the account's key is none of those an old password could have taken (a computer of hers
        // gave it a new one after the change), what is sent opens with none of them (review 8, R8-2).
        // The key as the send began counts: one sent while a rotation was landing went to the old key.
        let current = s.aliceKey ?? server.user("alice").current
        let currentId = try current.flatMap { $0.isEmpty ? nil : try wireId($0) }
        if !s.forged, let currentId, !currentId.isEmpty, !passwordLoot.isEmpty, passwordLoot[currentId] == nil {
            for key in passwordLoot.values {
                if try sealedTo(key, s.message) { throw Violation("old-password-reads", "keys an old password could have taken open \"\(s.text)\"") }
            }
        }
    }

    /// Every honest computer still reads what it read before. `final`: after the quiet period. Before
    /// it, a reading that fails on a computer of Alice's is excused while another of hers holds a key
    /// that opens it and the server's newest version doesn't seal that one (after a start over
    /// elsewhere, it hasn't had her password entered yet, asleep or not): the key isn't lost, only
    /// on its way back, as it comes once that computer does what the app asks. The final check holds
    /// every computer to it.
    func checkKept(_ final: Bool = false) async throws {
        for c in comps.filter({ !$0.stolen && ($0.isIn || $0.user == "bob") }) {
            // Signed out (another computer started over, a restore from before its sign-in): the person
            // signs in again, as the app asks. One asleep can't, and fetches nothing meanwhile: it is
            // checked once it wakes (the quiet period wakes every computer, then checks).
            var signedOut = false
            do {
                _ = try await c.c.api.listDevices()
            } catch {
                signedOut = statusOf(error) == 401
            }
            if signedOut {
                if !c.online { continue }
                try await signIn(c, c.user)
            }
            for (index, s) in sent.enumerated() where c.readable.contains(s.message.id) {
                let shown = await read(c, s)
                // Sent before a reset by email found no computer holding her keys: lost, as she accepted.
                if shown != s.text && c.user == "alice" && index < lostBefore { continue }
                if shown != s.text {
                    if !final && c.user == "alice", try await onItsWayBack(c, s) { continue }
                    throw Violation("key-lost", "\(c.name) read \"\(s.text)\" before, now \"\(shown)\"")
                }
            }
        }
    }

    /// The quiet period: the server is honest again, every computer is online, and Alice does only
    /// what the app offers her (Put mine back, her password). Then she must be able to remove the
    /// stolen computers and send to Bob, and her computers agree.
    func settleDown() async throws {
        swapped = nil
        faults.write { $0.removeAll() }
        for c in comps.filter({ !$0.online }) {
            c.online = true
            try await signIn(c, c.user)
        }
        for c in comps.filter({ $0.user == "alice" && $0.isIn && !$0.stolen }) { try await signIn(c, "alice") }
        await server.settle()
        // Put mine back where offered, then her password where asked.
        for round in 0..<3 {
            for c in honest() + bobs() {
                if await c.account.alert == .serverBehind {
                    let change = (try? await c.account.restoreChange()) ?? nil
                    note("\(c.name) puts back (\(change.map { "\($0)" } ?? "null"))")
                    var put = true
                    do {
                        try await c.account.restoreServer(grant: putBackGrant(c, change))
                    } catch {
                        note("\(c.name) put back: \(messageOf(error))")
                        put = false
                    }
                    // Refused, it says to enter her password instead.
                    if !put && c.user == "alice" { try await unlockWithKnownKeys(c, 0) }
                    await server.settle()
                }
            }
            // A computer it removed is back (the restore lost the removal): she removes it again.
            for c in honest() {
                let lost = await c.account.alert == .removalLost ? await c.account.lostRemoval : nil
                guard let lost else { continue }
                let failed = await keyChange(c, { await self.removalGrant(c, lost.id) }, { grant in try await c.account.removeDevice(lost.id, grant: grant) })
                if let failed { note("\(c.name) removes \(lost.name) again: \(failed)") }
                await server.settle()
            }
            // What the app offered so far was honest (Put mine back, removing again): no false alarm.
            if options.extended { try await checkQuiet("the quiet period's Put mine back (round \(round))", []) }
            // After a reset by email, every computer that has her messages asks for the new password,
            // and she enters it where asked.
            for c in await which(honest(), { await self.asks($0) }) {
                _ = await answer(c)
                await server.settle()
            }
            // A version her password's vault doesn't open (a version put back from before a reset, a
            // change whose vault never went in): she enters her password on a computer that has her
            // messages (Settings, Privacy, as a computer that can't open them says): flow D.
            if let newest = server.user("alice").backups.last, !VaultSeal.opens(newest.sealedKey, vault(), "alice") {
                for c in await which(honest(), { await $0.account.mode == .ready && $0.online }) {
                    if await flowD(c, vault()) {
                        note("\(c.name) gives her keys a vault her password opens")
                        await server.settle()
                        break
                    }
                }
            }
            for c in honest() {
                // The account as it was before she entered her password: a computer signed in again
                // there (removed and back) has a new one, and its alert is dismissed on the one before.
                let account = c.account
                let mode = await account.mode
                let alert = await account.alert
                if mode == .locked || alert == .untrustedBackup || alert == .tampered {
                    try await unlockWithKnownKeys(c, 0)
                    await account.dismissAlert()
                }
                await server.settle()
            }
            for c in bobs() {
                let account = c.account
                let mode = await account.mode
                let alert = await account.alert
                if let bobKey, !bobKey.isEmpty, mode == .locked || alert == .untrustedBackup || alert == .tampered {
                    var result: Unlocked
                    do {
                        switch try await account.unlock(vaultKey: bobKey) {
                        case .ok, .rotated: result = Unlocked(ok: true, reason: "")
                        case let .failed(reason, replacedAt): result = Unlocked(ok: false, reason: reason.rawValue, replacedAt: replacedAt)
                        }
                    } catch {
                        result = Unlocked(ok: false, reason: messageOf(error))
                    }
                    note("\(c.name) unlock: \(result.json)")
                    // A line it can't vouch for: his app joins it by a rotation, with his password (rejoin).
                    if !result.ok && result.reason == "stale" { _ = await rejoin(c, bobKey) }
                    await account.dismissAlert()
                }
                await server.settle()
            }
            for c in honest() + bobs() { try await signIn(c, c.user) }
            await server.settle()
            var states: [String] = []
            for c in honest() {
                let mode = await c.account.mode
                let alert = await c.account.alert
                let current = await c.account.ring?.current
                states.append("\(c.name) \(mode.rawValue)/\(alert?.rawValue ?? "null")/\(current.map { String($0.prefix(4)) } ?? "undefined")")
            }
            note("round \(round): \(states.joined(separator: ", ")); server v\(server.user("alice").backups.count)")
        }
        var working = await which(honest()) { await $0.account.mode == .ready }
        // After a reset by email, her password's vault opens nothing the account wrote, and no computer
        // could move the keys to it (none holds them, or none can write over a version it can't check):
        // she starts over (as the app offers), on a computer that has her messages if one does, which
        // carries its keys into the new start. With none, what was sent before is lost only where she
        // accepted it (no honest computer held her keys at the reset); since, as before. Without a
        // reset, that is no way out.
        let latest = server.user("alice").backups.last
        let opens = latest.map { VaultSeal.opens($0.sealedKey, vault(), "alice") } ?? true
        var stuck = working.isEmpty
        if !stuck {
            for x in honest() {
                let mode = await x.account.mode
                let alert = await x.account.alert
                if mode != .ready || alert == .untrustedBackup || alert == .tampered {
                    stuck = true
                    break
                }
            }
        }
        let fresh = working.first(where: \.online) ?? honest().first(where: \.online)
        if stuck && !opens && aliceEpoch > 0, let fresh {
            let carried = await fresh.account.mode == .ready
            if await keyChange(fresh, { await self.startOverGrant(fresh) }, { grant in try await fresh.account.startOver(grant: grant) }) == nil {
                note("\(fresh.name) starts over after the reset\(carried ? ", with her keys" : "")")
                if !carried && lostBefore > 0 { lostBefore = sent.count }
                await server.settle()
                for c in honest() where c !== fresh { try await unlockWithKnownKeys(c, 0) }
                await server.settle()
            }
            working = await which(honest()) { await $0.account.mode == .ready }
        }
        if working.isEmpty { throw Violation("no-path", "no honest computer of Alice's is ready after the quiet period") }
        // Extended runs: the person knows of a computer the thief linked only from the app. One her
        // computers count in must be announced on one of them that didn't lose its notes since it
        // joined (a reinstall wipes them).
        if options.extended {
            for thief in comps.filter({ $0.stolen && $0.isIn && $0.name.hasPrefix("ThiefMachine") }) {
                let id = await thief.account.local?.deviceId
                let before = { (at: Int?) in (at ?? -1) < (thief.madeAt ?? 0) }
                let watching = await which(honest()) { x in
                    guard before(x.reinstalledAt), before(x.madeAt), before(x.joinedAt) else { return false }
                    return await x.account.mode == .ready
                }
                var counted = false
                for c in watching {
                    let devices = await c.account.ring?.devices ?? []
                    if devices.contains(where: { $0.id == id }) {
                        counted = true
                        break
                    }
                }
                if !counted { continue }
                var told = false
                for c in watching {
                    let announced = await c.account.joined + (await c.account.joinedWhile?.devices ?? [])
                    if announced.contains(where: { $0.id == id }) {
                        told = true
                        break
                    }
                }
                if !told { throw Violation("unannounced", "\(thief.name), which the thief linked, is in Alice's account and no computer of hers said it joined") }
            }
        }
        // The person removes the computers the app announced as joined ("A computer was added", "While
        // ... was in your account, this computer joined") that aren't hers: a removed computer back
        // under a new id after a restore, one the thief linked.
        var ours = Set<String?>()
        for c in honest() { ours.insert(await c.account.local?.deviceId) }
        for c in await which(honest(), { await $0.account.mode == .ready }) {
            let announced = await c.account.joined + (await c.account.joinedWhile?.devices ?? [])
            for d in announced {
                if ours.contains(d.id) { continue }
                if !(await c.account.ring?.devices ?? []).contains(where: { $0.id == d.id }) { continue }
                let failed = await keyChange(c, { await self.removalGrant(c, d.id) }, { grant in try await c.account.removeDevice(d.id, grant: grant) })
                if let failed {
                    note("\(c.name) removes announced \(d.name): \(failed)")
                    continue
                }
                for x in await which(comps, { await $0.account.local?.deviceId == d.id }) {
                    x.isIn = false
                    x.removedId = d.id
                    x.loot = x.loot + (await x.account.ring?.keys ?? [])
                }
                await server.settle()
            }
            await c.account.dismissJoined()
            await c.account.dismissJoinedWhile()
        }
        // Remove what the thief holds.
        for thief in comps.filter({ $0.user == "alice" && $0.isIn && $0.stolen }) {
            let by = await which(honest()) { await $0.account.mode == .ready }.first
            let id = await thief.account.local?.deviceId
            guard let by, let id, !id.isEmpty else { throw Violation("no-path", "no computer to remove the stolen one from") }
            if !(await by.account.ring?.devices ?? []).contains(where: { $0.id == id }) {
                thief.isIn = false
                continue
            }
            if let failed = await keyChange(by, { await self.removalGrant(by, id) }, { grant in try await by.account.removeDevice(id, grant: grant) }) {
                throw Violation("no-path", "\(by.name) can't remove \(thief.name): \(failed)")
            }
            thief.isIn = false
            thief.removedId = id
            thief.loot = thief.loot + (await thief.account.ring?.keys ?? [])
            await server.settle()
        }
        // Everyone takes what happened; Bob accepts Alice's key as she shows it.
        for c in comps.filter({ $0.user == "bob" || ($0.isIn && !$0.stolen) }) { try await signIn(c, c.user) }
        await server.settle()
        // Her password where a computer of hers asks for it (locked, or "couldn't check"). One that
        // joins there by a rotation (rejoin: a line it can't vouch for, as after a restore) leaves those
        // that don't count it in (a start over dropped it) with a key they can't check: they ask in
        // turn once they take it, and she enters it there too.
        for _ in 0..<3 {
            let asking = await which(honest()) { x in
                if await x.account.mode == .locked { return true }
                return await x.account.alert == .untrustedBackup
            }
            if asking.isEmpty { break }
            for c in asking {
                try await unlockWithKnownKeys(c, 0)
                await c.account.dismissAlert()
                await server.settle()
            }
            for c in honest() { try await signIn(c, "alice") }
            await server.settle()
        }
        // The person opens the conversation (their keys are fetched again) and compares codes: each
        // accepts the other's key only as the other really has it.
        for b in named("bob") { await b.account.theirKeyChanged("alice") }
        for c in honest() { await c.account.theirKeyChanged("bob") }
        await server.settle()
        let aliceWire = server.user("alice").current
        let bobWire = server.user("bob").current
        for b in named("bob") { try await compareCodes(b, "alice", aliceWire) }
        for c in honest() {
            let mode = await c.account.mode
            let alert = await c.account.alert
            if mode == .locked || alert == .untrustedBackup { try await unlockWithKnownKeys(c, 0) }
            try await compareCodes(c, "bob", bobWire)
        }
        await server.settle()
        // Alice sends from each honest computer, and Bob reads it; Bob sends, and each reads it.
        let bob = await which(bobs()) { x in
            let mode = await x.account.mode
            return mode == .ready || mode == .unset
        }.first
        for c in honest() {
            let mode = await c.account.mode
            if mode != .ready { throw Violation("no-path", "\(c.name) is \(mode.rawValue) after the quiet period") }
            let text = "\(c.name) after the quiet period"
            let message: DirectMessage
            do {
                message = try await c.c.send(DM, "bob", text)
            } catch {
                throw Violation("no-path", "\(c.name) can't send after the quiet period: \(messageOf(error))")
            }
            let s = Sent(message: message, text: text, from: "alice", removedWhenSent: removedNow())
            sent.append(s)
            try await checkNew(s)
            if let bob, await bob.c.read(message, "alice") != text { throw Violation("no-path", "Bob can't read \(c.name)'s message after the quiet period") }
        }
        if let bob {
            let text = "Bob after the quiet period"
            let message: DirectMessage
            do {
                message = try await bob.c.send(DM, "alice", text)
            } catch {
                throw Violation("no-path", "Bob can't send after the quiet period: \(messageOf(error))")
            }
            let s = Sent(message: message, text: text, from: "bob", removedWhenSent: removedNow())
            sent.append(s)
            try await checkNew(s)
            for c in honest() {
                if await c.c.read(message, "bob") != text { throw Violation("no-path", "\(c.name) can't read Bob after the quiet period") }
            }
        }
        // A note from each of her computers, which every one of them reads.
        if options.notes {
            for c in honest() {
                let text = "\(c.name) note after the quiet period"
                let message: DirectMessage
                do {
                    message = try await c.c.send(NOTES, "alice", text)
                } catch {
                    throw Violation("no-path", "\(c.name) can't write a note after the quiet period: \(messageOf(error))")
                }
                let s = Sent(message: message, text: text, from: "alice", removedWhenSent: removedNow(), note: true)
                sent.append(s)
                try await checkNew(s)
                for other in honest() {
                    if await other.c.read(message, "alice") != text {
                        throw Violation("no-path", "\(other.name) can't read \(c.name)'s note after the quiet period")
                    }
                }
            }
        }
        // Honest computers agree: the same account key and computers.
        var views: [(name: String, current: String?, devices: String)] = []
        for c in honest() {
            let ring = await c.account.ring
            views.append((c.name, ring?.current, (ring?.devices ?? []).map(\.id).sorted().joined(separator: ",")))
        }
        for v in views where v.current != views[0].current || v.devices != views[0].devices {
            throw Violation("diverged", "\(v.name) \(v.current ?? "undefined") [\(v.devices)] vs \(views[0].name) \(views[0].current ?? "undefined") [\(views[0].devices)]")
        }
        try checkRetiredVaults()
        try await checkKept(true)
    }

    /// The person on `c` reads the safety code with `other`, whose computers use `wire` (the server's
    /// current key for them, the server honest again): the codes match when the code is for that key,
    /// and the person says so ("The codes match"), which accepts it.
    private func compareCodes(_ c: Comp, _ other: String, _ wire: String?) async throws {
        guard let wire, !wire.isEmpty, let jwk = Keys.parseWire(wire) else { return }
        let real = try Keys.keyId(jwk)
        let shown = (try? await c.account.safetyCodeFor(other)) ?? nil
        if shown?.keyId == real { _ = try? await c.account.acknowledge(other, keyId: real, verified: true) }
    }

    /// Computers whose removal stands now: the server holds it.
    private func removedNow() -> [String] {
        comps.filter { x in x.removedId.map { present($0) && server.user(x.user).removedDevices.contains($0) } ?? false }.map(\.name)
    }
}
