// Sixth review of the DM keys (2026-12-07, cleanup 42ff062a). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the problem is there; the failure message shows what
// went wrong. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import { decryptV2, deriveDMKey, messageHeader } from "@/lib/crypto.js";
import { generateRecoveryKey } from "../recovery-key.js";
import { SET_UP_MARK } from "../account.js";
import { fromBase64, importPrivate, importPublic, keyId, parseWireKey, randomBytes, toBase64, toWireKey } from "../primitives.js";
import { writeFields } from "../versions.js";
import { newStoredKey } from "../ring.js";
import { IDBFactory } from "fake-indexeddb";
import { App06, Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ordinaryWrite } from "./hostile.js";

const DM = "dm-ab";

type Saved = { users: Map<string, ReturnType<typeof copyUser>>; sessions: ReturnType<FakeServer["saveSessions"]> };

function copyUser(u: ReturnType<FakeServer["user"]>) {
  return {
    current: u.current, history: new Map(u.history), backups: [...u.backups], devices: new Map(u.devices),
    removedDevices: new Set(u.removedDevices), signingKeys: new Map(u.signingKeys), verifiers: new Map(u.verifiers),
  };
}

/** The server's database as a backup of it holds it. */
function snapshot(server: FakeServer): Saved {
  return { users: new Map([...server.users].map(([id, u]) => [id, copyUser(u)])), sessions: server.saveSessions() };
}

/** The database put back from `saved`: sessions made since answer 401. */
function restore(server: FakeServer, saved: Saved): void {
  for (const [id, u] of saved.users) Object.assign(server.user(id), copyUser(u));
  server.restoreSessions(saved.sessions);
}

/**
 * Whether the real server would store a DM this computer sends now (ws/handler/dm.rs send_dm):
 * once its account set up, only from a session that is one of the computers the latest version
 * seals the backup key for. The fake server's sendDm stores whatever it is given.
 */
function realServerStores(server: FakeServer, c: Computer): boolean {
  const backups = server.user(c.account.userId).backups;
  const latest = backups[backups.length - 1];
  return !latest || !!latest.deviceKeys[c.account.local!.deviceId];
}

describe("review 6 PoCs", () => {
  it("R6-1. an honest restore and Put mine back from one computer tell the other computer its key backup was tampered with", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    // The night's backup of the server's database: Alice has set up on her Mac.
    const nightly = snapshot(server);
    // In the morning she adds her PC with her recovery key.
    await pc.signIn("alice");
    expect((await pc.account.unlock(recovery)).ok).toBe(true);
    await server.settle();
    await mac.signIn("alice");
    mac.account.dismissJoined();
    // The server's disk fails, and it is restored from the night's backup. Both apps start again.
    restore(server, nightly);
    await mac.signIn("alice");
    await pc.signIn("alice");
    const before = { mac: mac.account.alert, pc: pc.account.alert };
    // Alice does what the Mac offers: Put mine back. No approval is asked (the key is the same).
    const change = await mac.account.restoreChange();
    await mac.account.restoreServer();
    await server.settle();
    await pc.signIn("alice");
    await mac.signIn("alice");
    const after = { change, mac: mac.account.alert, pc: pc.account.alert, pcMode: pc.account.mode };

    // Nothing but Alice's own two computers ever wrote: no computer was added, none had its keys
    // changed, and none was left out by anyone but the honest server's restore and her own Put
    // mine back. The alert that says otherwise sends her to remove computers she doesn't know.
    expect({ before, after }).toEqual({
      before: { mac: "server-behind", pc: "server-behind" },
      after: { change: null, mac: null, pc: null, pcMode: "ready" },
    });
  });

  it("R6-1b. a removed computer that starts over: Alice's other computer, entering the new recovery key, is told its backup was tampered with", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Old laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    expect((await laptop.account.unlock(recovery)).ok).toBe(true);
    await mac.signIn("alice");
    mac.account.dismissJoined();
    // Alice gives the old laptop away and removes it (the real server signs it out).
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    // Months later her Mac is lost, and its recovery key with it. The old laptop is what she has:
    // she signs in there, it is locked, and she starts over, as the app offers.
    await laptop.signIn("alice");
    expect(laptop.account.mode).toBe("locked");
    const fresh = generateRecoveryKey();
    await laptop.account.startOver(fresh, server.approve("alice"));
    // She finds the Mac again; it says the backup changed, and she enters her new recovery key.
    await mac.signIn("alice");
    const before = mac.account.alert;
    mac.account.dismissAlert();
    const unlocked = await mac.account.unlock(fresh);
    expect({ before, unlocked, after: mac.account.alert }).toEqual({ before: "untrusted-backup", unlocked: { ok: true }, after: null });
  });

  it("R6-1c. a join whose write was lost leaves the computer counting itself in: once another computer makes a new recovery key it says the backup was tampered with, and sends into nothing", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await pc.signIn("alice");
    // The PC's one write as it joins doesn't reach the server (the connection drops).
    const honest = pc.api.putKeyBackup;
    pc.api.putKeyBackup = async () => {
      pc.api.putKeyBackup = honest;
      throw new TypeError("Failed to fetch");
    };
    const first = await pc.account.unlock(recovery).then((r) => r, (e: Error) => e.message);
    expect(first).toBe("Failed to fetch");
    // Before she tries again, she makes a new recovery key on the Mac (Settings, Privacy).
    await mac.account.replaceRecoveryKey(generateRecoveryKey());
    await server.settle();
    await pc.signIn("alice");
    const backups = server.user("alice").backups;
    const sealed = !!backups[backups.length - 1].deviceKeys[pc.account.local!.deviceId];
    // The PC never joined: it is to ask for the recovery key, as a new computer does.
    expect({ mode: pc.account.mode, alert: pc.account.alert, sealed }).toEqual({ mode: "locked", alert: null, sealed: false });
  });

  it("R6-2. after a restore that lost a computer's joining, the app sends from it with no error while the real server drops every message", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const bob = new Computer(server, "Bob");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await bob.signIn("bob");
    const nightly = snapshot(server);
    await pc.signIn("alice");
    expect((await pc.account.unlock(recovery)).ok).toBe(true);
    await server.settle();
    restore(server, nightly);
    await pc.signIn("alice");
    await mac.signIn("alice");
    // Alice writes to Bob from her PC. The app takes it (no error, nothing in the composer's place).
    const sealed = await pc.account.encrypt(DM, "bob", "see you at 6").then((s) => s, (e: Error) => `refused: ${e.message}`);
    const taken = !sealed.startsWith("refused");
    // The real server stores a set-up account's DM only from one of the computers its latest version
    // seals the backup key for; the restored copy doesn't seal the PC.
    const stored = realServerStores(server, pc);
    expect({ pcAlert: pc.account.alert, appSends: taken, serverStores: stored }).toEqual({
      pcAlert: "server-behind",
      // Either the app refuses with a reason (and the alert's Put mine back), or the server stores it.
      appSends: stored,
      serverStores: stored,
    });
  });

  it("R6-8. a restore from before a start over leaves the computer that started over unable to send, with nothing the app offers working", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const bob = new Computer(server, "Bob");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await bob.signIn("bob");
    await bob.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    // The night's backup of the server's database.
    const nightly = snapshot(server);
    // Alice's Mac is lost, and her recovery key with it. On a new PC she starts over, as the app
    // offers ("I don't have my recovery key", Start over), with a fresh approval.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(pc.account.mode).toBe("locked");
    const newRecovery = generateRecoveryKey();
    await pc.account.startOver(newRecovery, server.approve("alice"));
    expect(pc.account.mode).toBe("ready");
    // The server is restored from the night's backup. Alice signs in again (her session is newer).
    restore(server, nightly);
    await pc.signIn("alice");
    // What the app offers: Put mine back (when it says the server is behind), the new recovery key
    // (the alert, Settings), Start over ("I don't have my recovery key", on a locked computer).
    const offered = {
      mode: pc.account.mode,
      alert: pc.account.alert,
      send: await pc.send(DM, "bob", "are you there?").then(() => "sent", (e: Error) => e.message),
      putBack: await pc.account.restoreServer().then(() => "put back", (e: Error) => e.message),
      recoveryKey: await pc.account.unlock(newRecovery).then((r) => (r.ok ? "ok" : r.reason), (e: Error) => e.message),
      startOver: await pc.account.startOver(generateRecoveryKey(), server.approve("alice")).then(() => "started over", (e: Error) => e.message),
    };
    // Something must get her sending again.
    const sends = await pc.send(DM, "bob", "are you there?").then(() => true, () => false);
    expect({ offered, sends }).toEqual({ offered, sends: true });
  });

  it("R6-11. a key the stolen laptop writes in as Bob's: a PC that joins later seals to it without a word, and goes on after the laptop is removed; the Mac's notice offers to accept it, though the server names Bob's own key", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const bob = new Computer(server, "Bob");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    expect((await laptop.account.unlock(recovery)).ok).toBe(true);
    await bob.signIn("bob");
    await bob.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await laptop.send(DM, "bob", "hi from the laptop");
    await server.settle();
    // The laptop is stolen. Before Alice notices, the thief writes one ordinary version, within
    // every rule the server holds it to, whose ring keeps Bob as set up under a key of the thief's.
    const evil = await newStoredKey();
    const ring = laptop.account.ring!;
    const planted = { ...ring.contacts.bob, keyId: await keyId(evil.publicKey), publicKey: toWireKey(evil.publicKey), seenAt: new Date(Date.now() + 60_000).toISOString() };
    expect(await ordinaryWrite(laptop, { ...ring, contacts: { ...ring.contacts, bob: planted } })).toBe(true);
    // The Mac, online, takes that version: what it shows Alice now.
    const macNotice = mac.account.notices.get("bob");
    // Alice adds her PC with her recovery key, as anyone adds a computer.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect((await pc.account.unlock(recovery)).ok).toBe(true);
    await server.settle();
    // She sees "A computer was added" for the PC (hers) and removes the stolen laptop from the Mac.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.signIn("alice");
    const thiefReads = async (m: DMMessage) => {
      const pair = await deriveDMKey(await importPrivate(evil.privateKey), await importPublic(parseWireKey(server.user("alice").current!)!), DM);
      const opened = await decryptV2(m.ciphertext, pair, { dmChannelId: DM, senderId: "alice" }).catch(() => null);
      if (opened !== null) return opened;
      for (const wire of server.user("alice").history.keys()) {
        const p = await deriveDMKey(await importPrivate(evil.privateKey), await importPublic(parseWireKey(wire)!), DM);
        const o = await decryptV2(m.ciphertext, p, { dmChannelId: DM, senderId: "alice" }).catch(() => null);
        if (o !== null) return o;
      }
      return null;
    };
    // After the removal, the PC writes to Bob. The server is honest: it names Bob's own key.
    const fromPc = await pc.send(DM, "bob", "the PC, after the laptop is gone").then((m) => m, () => null);
    // On the Mac, the notice's Accept new key (what most people press).
    let macAccepted: string | null = null;
    // First she compares codes with Bob, as the notice offers: the code is worked out for Bob's own
    // key (it matches his), and "The codes match" accepts that key, the one Accept would act on.
    const code = await mac.account.safetyCodeFor("bob");
    const codeIsBobs = code?.keyId === (await keyId(parseWireKey(server.user("bob").current!)!));
    const codesMatchAccepts = code ? await mac.account.acknowledge("bob", code.keyId, true) : null;
    if (process.env.R6_DEBUG) console.log({ codeIsBobs, codesMatchAccepts });
    expect({ codeIsBobs, codesMatchAccepts }).toEqual({ codeIsBobs: true, codesMatchAccepts: true });
    if (macNotice?.kind === "changed") {
      // So she presses Accept new key, the notice's other button.
      await mac.account.acknowledge("bob", macNotice.contact.keyId);
      const fromMac = await mac.send(DM, "bob", "the Mac, after accepting").then((m) => m, () => null);
      macAccepted = fromMac && (await thiefReads(fromMac));
    }
    expect({
      pcThiefReads: fromPc && (await thiefReads(fromPc)),
      bobReadsPc: fromPc && (await bob.read(fromPc, "alice")),
      macNoticeKey: macNotice?.contact.keyId === planted.keyId ? "the thief's" : macNotice?.contact.keyId ?? null,
      macAcceptedThiefReads: macAccepted,
    }).toEqual({ pcThiefReads: null, bobReadsPc: "the PC, after the laptop is gone", macNoticeKey: null, macAcceptedThiefReads: null });
  });

  it("R6-13. one version the Mac can't check, naming its own key and sealing for the laptop it removed, marks that key as the laptop's for good: sending stays refused after the server is honest again", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const bob = new Computer(server, "Bob");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    expect((await laptop.account.unlock(recovery)).ok).toBe(true);
    await bob.signIn("bob");
    await mac.signIn("alice");
    const laptopId = laptop.account.local!.deviceId;
    await mac.account.removeDevice(laptopId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    // A server that wants Alice to change her key again puts one version it made on top: her
    // current key, a seal (any bytes) said to be for the laptop, a ring nobody can open.
    const alice = server.user("alice");
    const latest = alice.backups[alice.backups.length - 1];
    const { writeVerifier } = await writeFields(fromBase64(mac.account.local!.backupKey!), null, "alice");
    const forged = server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: { ...latest.deviceKeys, [laptopId]: toBase64(randomBytes(120)) },
      data: toBase64(randomBytes(200)), writer: null, signature: null,
    }, writeVerifier);
    await server.settle();
    await mac.signIn("alice");
    const whileLying = await mac.send(DM, "bob", "during").then(() => "sent", (e: Error) => e.message);
    // The server is honest again: the version it made is gone, the latest is the Mac's own.
    alice.backups.splice(alice.backups.indexOf(forged), 1);
    await mac.signIn("alice");
    const after = await mac.send(DM, "bob", "after").then(() => "sent", (e: Error) => e.message);
    expect({ whileLying, after, alert: mac.account.alert }).toEqual({ whileLying, after: "sent", alert: null });
  });

  it("R6-3. a 0.6 contact whose message starts with the four invisible characters is pinned as set up: from then on Alice sends v2, which 0.6 can't read", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    const bob06 = new App06(server, new IDBFactory(), "bob");
    await bob06.start();
    // Alice (set up) writes to Bob (on 0.6): v1, with the set-up mark before her text.
    const hello = await mac.send(DM, "bob", "lunch?");
    const bobSees = await bob06.read(hello, "alice");
    // Bob's 0.6 app shows "lunch?" (the mark is invisible). He copies her message and pastes it
    // into his reply, as people do, so his text starts with what he copied.
    const reply = await bob06.send(DM, "alice", `${bobSees} -> yes, 12:30`);
    expect(await mac.read(reply, "bob")).toBe("lunch? -> yes, 12:30");
    // Bob never set up: he is on 0.6, whose app reads v1 only.
    const next = await mac.send(DM, "bob", "great, see you");
    // What Bob's 0.6 app shows: Alice's own set-up mark before her text is invisible, as it was before.
    const bobReadsNext = (await bob06.read(next, "alice")).replace(/^[⁠-⁣]+/, "");
    expect({
      bobSawMark: bobSees.startsWith(SET_UP_MARK),
      format: messageHeader(next.ciphertext) ? "v2" : "v1",
      bobReadsNext,
    }).toEqual({ bobSawMark: true, format: "v1", bobReadsNext: "great, see you" });
  });
});

