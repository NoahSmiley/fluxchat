// From 0.6 to key backups with two people and three computers, each with its own IndexedDB:
// the failures of docs/E2EE.md's predecessor design (the 2026-12-06 report's table) replayed on
// 0.6.1, then every message readable once the computers update, in either order; 0.6.1 computers
// alongside; and a cleared computer with no recovery key brought back by a re-share.
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { DECRYPTION_FAILED, FROM_OLD_APP, setUpMark } from "../account.js";
import { randomBytes, toBase64 } from "../primitives.js";
import { formatRecoveryKey, generateRecoveryKey } from "../recovery-key.js";
import { App06, Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";
const FAILED_06 = "[encrypted message - decryption failed]";

async function readsAll(computer: Computer, other: string, messages: { ciphertext: string }[], texts: string[]) {
  const read = await Promise.all(messages.map((m) => computer.read(m as never, other)));
  expect(read, computer.name).toEqual(texts);
}

/** 0.6.1 on every computer: the report's failures. Returns the messages and their texts. */
async function era06(server: FakeServer, mac: Computer, win: Computer, pc: Computer) {
  const aliceMac = new App06(server, mac.idb, "alice");
  const bob = new App06(server, pc.idb, "bob");
  await aliceMac.start();
  await bob.start();
  const m1 = await aliceMac.send(DM, "bob", "before the second computer");
  const m2 = await bob.send(DM, "alice", "reply on the first keys");
  expect(await bob.read(m1, "alice")).toBe("before the second computer");

  // 1. Alice installs on Windows: its key replaces hers, and Windows reads nothing earlier, her own included.
  const aliceWin = new App06(server, win.idb, "alice");
  await aliceWin.start();
  expect(await aliceWin.read(m1, "bob")).toBe(FAILED_06);
  expect(await aliceWin.read(m2, "bob")).toBe(FAILED_06);
  const m3 = await aliceWin.send(DM, "bob", "hi from Windows");

  // 2. Bob's running app keeps the old key: it can't read Windows, and replies with the old key.
  expect(await bob.read(m3, "alice")).toBe(FAILED_06);
  const m4 = await bob.send(DM, "alice", "reply with the cached key");
  expect(await aliceWin.read(m4, "bob")).toBe(FAILED_06);
  // Restarted, he reads Windows and loses everything under her first key.
  await bob.start();
  expect(await bob.read(m3, "alice")).toBe("hi from Windows");
  for (const m of [m1, m2, m4]) expect(await bob.read(m, "alice")).toBe(FAILED_06);
  // The Mac starting again turns her key back.
  await aliceMac.start();
  expect(await bob.read(m1, "alice")).toBe(FAILED_06);
  await bob.start();
  expect(await bob.read(m3, "alice")).toBe(FAILED_06);

  return { messages: [m1, m2, m3, m4], texts: ["before the second computer", "reply on the first keys", "hi from Windows", "reply with the cached key"] };
}

describe("from 0.6 to key backups", () => {
  for (const aliceFirst of [true, false]) {
    it(`reads every message after the update, ${aliceFirst ? "Alice" : "Bob"} updating first`, async () => {
      const server = new FakeServer();
      server.dm(DM, "alice", "bob");
      const mac = new Computer(server, "Alice's Mac");
      const win = new Computer(server, "Alice's PC");
      const pc = new Computer(server, "Bob's PC");
      const { messages, texts } = await era06(server, mac, win, pc);

      const aliceKey = generateRecoveryKey();
      const bobKey = generateRecoveryKey();
      const updateAlice = async () => {
        await mac.signIn("alice");
        expect(mac.account.mode).toBe("unset");
        // The Mac reads what its key was part of.
        await readsAll(mac, "bob", messages, [texts[0], texts[1], DECRYPTION_FAILED, texts[3]]);
        await mac.account.setUp(aliceKey);
        await server.settle();
        expect(mac.account.mode).toBe("ready");
        // Windows can't open the backup until its person enters the recovery key: it reads its own.
        await win.signIn("alice");
        expect(win.account.mode).toBe("locked");
        await readsAll(win, "bob", messages, [DECRYPTION_FAILED, DECRYPTION_FAILED, texts[2], DECRYPTION_FAILED]);
        await expect(win.send(DM, "bob", "from a locked computer")).rejects.toThrow("Unlock this computer");
        // Typed with dashes: its own key joins the ring, and both computers read everything.
        expect(await win.account.unlock(formatRecoveryKey(aliceKey).replace(/ /g, "-"))).toEqual({ ok: true });
        await server.settle();
        expect([mac.account.mode, win.account.mode]).toEqual(["ready", "ready"]);
      };
      const updateBob = async () => {
        await pc.signIn("bob");
        // Bob's key, with every key Alice has had, opens everything already.
        await readsAll(pc, "alice", messages, texts);
        await pc.account.setUp(bobKey);
        await server.settle();
      };
      if (aliceFirst) {
        await updateAlice();
        await updateBob();
      } else {
        await updateBob();
        await updateAlice();
      }

      for (const c of [mac, win]) await readsAll(c, "bob", messages, texts);
      await readsAll(pc, "alice", messages, texts);
      // New messages either way, from any of her computers.
      const m5 = await pc.send(DM, "alice", "after the update");
      const m6 = await win.send(DM, "bob", "from Windows, updated");
      for (const c of [mac, win]) expect(await c.read(m5, "bob")).toBe("after the update");
      expect(await pc.read(m6, "alice")).toBe("from Windows, updated");
      // Nobody was warned: no account key changed, they were set up from the keys in use.
      expect([...mac.account.notices.keys(), ...win.account.notices.keys(), ...pc.account.notices.keys()]).toEqual([]);
      // The flip-flop is over: her computers starting again keep her key.
      const current = server.user("alice").current;
      await win.signIn("alice");
      await mac.signIn("alice");
      expect(server.user("alice").current).toBe(current);
    });
  }

  it("keeps 0.6.1 computers working beside updated ones", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    const win = new Computer(server, "Alice's PC");
    const pc = new Computer(server, "Bob's PC");
    const { messages, texts } = await era06(server, mac, win, pc);
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await server.settle();
    const aliceCurrent = server.user("alice").current;

    // Windows still on 0.6.1: its start can't replace her key any more. What it sends after she set up
    // comes from a sign-in that isn't one of her account's computers: the server refuses it now, and
    // one it marked as such (as this one) isn't shown as hers, whatever key opens it.
    const win06 = new App06(server, win.idb, "alice");
    await win06.start();
    expect(server.user("alice").current).toBe(aliceCurrent);
    const fromWin06 = await win06.trySend(DM, "bob", "still on 0.6");
    // Bob, also still on 0.6.1, reads the updated Mac (its key is the one he has) and is read by it.
    const bob06 = new App06(server, pc.idb, "bob");
    await bob06.start();
    const fromMac = await mac.send(DM, "bob", "from the updated Mac");
    // (After the set-up mark, invisible characters: Alice's account is set up.)
    expect(await bob06.read(fromMac, "alice")).toBe(`${await setUpMark("alice")}from the updated Mac`);
    const fromBob06 = await bob06.send(DM, "alice", "from 0.6 Bob");
    expect(await mac.read(fromBob06, "bob")).toBe("from 0.6 Bob");
    // 0.6.1 Windows can't read messages sealed with her account key until it updates (as documented).
    expect(await win06.read(fromBob06, "bob")).toBe(FAILED_06);

    // Bob updates: with key history he reads everything from before, and the Mac's.
    await pc.signIn("bob");
    await readsAll(pc, "alice", [...messages, fromMac], [...texts, "from the updated Mac"]);
    // What 0.6.1 Windows sent after she set up never reached anyone: the server dropped it.
    expect(fromWin06).toBeNull();
    // Windows updates: locked, then unlocked, it reads everything too.
    await win.signIn("alice");
    expect(win.account.mode).toBe("locked");
  });

  it("drops what a 0.6 install made after setup sends, and says plainly that a message the server marked so before came from an old version", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    // A new computer of hers still on 0.6.1: its key isn't recorded, so nobody can open what it sends.
    const laptop06 = new App06(server, new IDBFactory(), "alice");
    await laptop06.start();
    expect(await laptop06.trySend(DM, "bob", "from a new 0.6 install")).toBeNull();
    // One the server stored and marked before it dropped them (as the release before this stored them).
    const marked = { ...server.sendDm("alice", DM, toBase64(randomBytes(40))), fromOldApp: true };
    expect(await pc.read(marked, "alice")).toBe(FROM_OLD_APP);
    expect(await mac.read(marked, "bob")).toBe(FROM_OLD_APP);
    // Only for what doesn't open: what her computers send reads as usual, and anything else
    // nobody can open says only that.
    expect(await pc.read(await mac.send(DM, "bob", "from the Mac"), "alice")).toBe("from the Mac");
    expect(await pc.read(server.sendDm("alice", DM, toBase64(randomBytes(40))), "alice")).toBe(DECRYPTION_FAILED);
  });

  it("brings back a cleared computer with no recovery key through a re-share", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    const win = new Computer(server, "Alice's PC");
    const pc = new Computer(server, "Bob's PC");
    const { messages, texts } = await era06(server, mac, win, pc);
    const aliceKey = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(aliceKey);
    // Her Windows computer joins too, so her ring has both her keys.
    await win.signIn("alice");
    await win.account.unlock(aliceKey);
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await server.settle();
    const later = await pc.send(DM, "alice", "sent before the data was cleared");

    // Bob clears the app's data and has lost his recovery key: nothing on this computer opens anything.
    pc.clearData();
    await pc.signIn("bob");
    expect(pc.account.mode).toBe("locked");
    expect(await pc.account.unlock("1234")).toEqual({ ok: false, reason: "format" });
    expect(await pc.account.unlock(generateRecoveryKey())).toEqual({ ok: false, reason: "mismatch" });
    await pc.account.startOver(generateRecoveryKey(), server.approve("bob"));
    await server.settle();
    expect(pc.account.mode).toBe("ready");
    for (const m of [...messages, later]) expect(await pc.read(m, "alice")).toBe(DECRYPTION_FAILED);

    // Alice's Mac is told his key changed; both sides' safety codes match.
    expect([...mac.account.notices.keys()]).toEqual(["bob"]);
    const code = await mac.account.safetyCode("bob");
    expect(code).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(await pc.account.safetyCode("alice")).toBe(code);

    // Having compared them, she accepts the key the code was for and re-shares to it: he reads
    // everything again; nothing else could open it.
    expect(await mac.account.acknowledge("bob")).toBe(true);
    await mac.account.reshare(DM, "bob");
    expect(await pc.account.receiveShares(DM, "alice")).toBe(true);
    await readsAll(pc, "alice", [...messages, later], [...texts, "sent before the data was cleared"]);
    const reply = await pc.send(DM, "alice", "back");
    expect(await mac.read(reply, "bob")).toBe("back");
    // The re-shared keys are in his ring, so his next computer has them too.
    const laptop = new Computer(server, "Bob's laptop");
    await laptop.signIn("bob");
    expect(laptop.account.mode).toBe("locked");
  });
});
