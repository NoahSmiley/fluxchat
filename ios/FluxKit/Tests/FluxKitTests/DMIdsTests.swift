import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/ids.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Ids a version, the server or a message names, as the records here are keyed by (docs/E2EE.md,
// "Ids"): a computer, a person or a conversation named `constructor`, `toString` or `__proto__` is
// only ever its own entry, never what every object has, so the desktop and the phone read every
// version the same way. The server takes a computer's id only as the apps make it (16 characters of
// base64url, keys.rs valid_device_id), but a ring is sealed, and the server names people and DMs.
//
// Where Swift isn't JavaScript: a Swift dictionary has no prototype, so these ids are ordinary
// strings to it, and the desktop's own()/setOwn() are plain subscripts here. Where the desktop
// checks that a record's prototype is still Object.prototype (no id was taken for, or replaced,
// what every object has), the phone's check is the outcome that guards: the record holds each id
// as one entry of its own, and nothing else.

private let NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]

/// The id of a key as the server hands it out.
private func idOf(_ wire: String) throws -> String {
    try Keys.keyId(try #require(Keys.parseWire(wire)))
}

private func entry(_ keyId: String, _ seenAt: String) -> ContactKey {
    ContactKey(keyId: keyId, publicKey: "wire", setUp: true, seenAt: seenAt)
}

@Suite(.serialized) struct DMIdsTests {
    @Suite("a record keyed by ids") struct Records {
        @Test("finds only its own entries, and keeps every id as one, __proto__ included")
        func findsOnlyItsOwnEntries() throws {
            var record: [String: String] = [:]
            for name in NAMES { #expect(record[name] == nil) }
            // own(record, null) and own(null, "constructor"): no id, or no record, finds nothing.
            let noId: String? = nil
            #expect(noId.flatMap { record[$0] } == nil)
            let noRecord: [String: String]? = nil
            #expect(noRecord?["constructor"] == nil)
            for name in NAMES { record[name] = "for \(name)" }
            // Object.getPrototypeOf(record) is Object.prototype: each id is one entry of the record's own.
            #expect(Set(record.keys) == Set(NAMES))
            for name in NAMES { #expect(record[name] == "for \(name)") }
            // As it is stored and backed up: an entry like any other (written as a ring is sealed, read
            // as a ring is opened, JSON.parse's way).
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            let text = String(decoding: try encoder.encode(record), as: UTF8.self)
            let again = try JSONDecoder().decode([String: String].self, from: try JSJSON.data(text))
            for name in NAMES { #expect(again[name] == "for \(name)") }
        }

        @Test("merges people and conversations under any id, as their own entries")
        func mergesUnderAnyId() {
            let a = Dictionary(uniqueKeysWithValues: NAMES.map { ($0, entry("a-\($0)", "2026-01-01T00:00:00.000Z")) })
            let b = Dictionary(uniqueKeysWithValues: NAMES.map { ($0, entry("b-\($0)", "2026-01-02T00:00:00.000Z")) })
            for merged in [Rings.mergeContacts(a, b), Rings.mergeContacts([:], b), Rings.mergeContacts(b, [:])] {
                #expect(Set(merged.keys) == Set(NAMES))
                for name in NAMES { #expect(merged[name]?.keyId == "b-\(name)") }
            }
            // One side alone: never the other's built-ins.
            let one = Rings.mergeContacts([:], ["someone": entry("k", "2026-01-01T00:00:00.000Z")])
            for name in NAMES { #expect(one[name] == nil) }

            let key = { (n: UInt8) in Base64.encode(Data(repeating: n, count: 32)) }
            let keys = Rings.mergeConversationKeys(["constructor": [key(1)]], ["__proto__": [key(2)], "constructor": [key(3)], "toString": [key(4)]])
            #expect(Set(keys.keys) == ["constructor", "__proto__", "toString"])
            #expect([keys["constructor"], keys["__proto__"], keys["toString"]] == [[key(1), key(3)], [key(2)], [key(4)]])
        }
    }

    @Suite("ids every object has") struct BuiltIns {
        @Test("a version listing computers named constructor, __proto__, toString: none is taken in, on a walk or a first look, and none is sealed for")
        func computersNamedSoAreNeverTakenIn() async throws {
            let server = FakeServer()
            server.dm("dm-ab", "alice", "bob")
            let vault = newVaultKey()
            let mac = Computer(server, "Mac")
            try await mac.signIn("alice")
            try await mac.account.setUp(vaultKey: vault, grant: nil)
            let laptop = Computer(server, "Laptop")
            try await laptop.signIn("alice")
            #expect(try await laptop.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            // Each signed by itself, as a computer writing itself in would be; the backup key sealed for none.
            var planted: [RingDevice] = []
            for id in ["constructor", "__proto__", "toString"] {
                let signing = DeviceKeyPair.newSigningKey()
                let keys = (id: id, publicKey: DeviceKeyPair.newDeviceKey().publicKey, signingKey: signing.publicKey)
                planted.append(RingDevice(
                    id: keys.id, name: "Mac", platform: "macOS", fingerprint: nil, publicKey: keys.publicKey, signingKey: keys.signingKey,
                    addedAt: JS.isoString(),
                    proof: try Signing.sign(try signing.signing, Rings.deviceStatement("alice", id: keys.id, publicKey: keys.publicKey,
                                                                                      signingKey: keys.signingKey))))
            }
            let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
            let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
            let laptopRing = try #require(await laptop.account.ring)
            var ring = laptopRing
            ring.devices = laptopRing.devices + planted
            let version = latest.version + 1
            var deviceKeys: [String: String] = [:]
            for d in laptopRing.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
            server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                      data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                          Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
            await mac.idle()

            let win = Computer(server, "Windows")
            try await win.signIn("alice")
            #expect(try await win.account.unlock(vaultKey: vault) == .ok)
            await win.idle()
            for c in [mac, win] {
                #expect(await c.account.alert == .tampered)
                #expect(await c.account.devices().map(\.device.name).sorted() == ["Laptop", "Mac", "Windows"])
                let known = try #require(await c.account.local).knownDevices ?? [:]
                // Object.getPrototypeOf(known) is Object.prototype: no planted id is an entry of it (below).
                for d in planted { #expect(known[d.id] == nil) }
            }
            // What the Mac writes next lists none of them, and seals the backup key for none.
            try await rewrite(mac)
            let newest = try #require(server.user("alice").backups.last)
            let written = try Rings.openRing(newest.data, try Base64.decode(try #require(await mac.account.local?.backupKey)), "alice",
                                             newest.version, try idOf(newest.publicKey))
            #expect(written.devices.map(\.name).sorted() == ["Laptop", "Mac", "Windows"])
            for d in planted { #expect(newest.deviceKeys[d.id] == nil) }
        }

        @Test("people named constructor, __proto__ and toString: each is kept as their own, written, taken by a computer joining, and read and sent to there")
        func peopleNamedSoAreTheirOwn() async throws {
            let server = FakeServer()
            let people = ["constructor", "__proto__", "toString"]
            for (i, who) in people.enumerated() { server.dm("dm-\(i)", "alice", who) }
            let vault = newVaultKey()
            let mac = Computer(server, "Mac")
            try await mac.signIn("alice")
            try await mac.account.setUp(vaultKey: vault, grant: nil)
            var theirs: [String: Computer] = [:]
            for who in people {
                let pc = Computer(server, "\(who)'s PC")
                try await pc.signIn(who)
                try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
                theirs[who] = pc
            }
            var replies: [DirectMessage] = []
            for (i, who) in people.enumerated() {
                try await mac.send("dm-\(i)", who, "hi \(who)")
                replies.append(try await theirs[who]!.send("dm-\(i)", "alice", "hi from \(who)"))
            }
            for (i, who) in people.enumerated() { #expect(await mac.read(replies[i], who) == "hi from \(who)") }
            await mac.idle()
            let laptop = Computer(server, "Laptop")
            try await laptop.signIn("alice")
            #expect(try await laptop.account.unlock(vaultKey: vault) == .ok)
            await laptop.idle()
            for c in [mac, laptop] {
                let contacts = try #require(await c.account.ring).contacts
                // Object.getPrototypeOf(contacts) is Object.prototype: each person is one entry of its own.
                #expect(Set(contacts.keys) == Set(people))
                for who in people { #expect(contacts[who]?.keyId == (try idOf(try #require(server.user(who).current)))) }
                #expect(await c.account.alert == nil)
            }
            for (i, who) in people.enumerated() {
                #expect(await laptop.read(replies[i], who) == "hi from \(who)")
                #expect(await theirs[who]!.read(try await laptop.send("dm-\(i)", who, "from the laptop to \(who)"), "alice") == "from the laptop to \(who)")
            }
        }
    }
}
