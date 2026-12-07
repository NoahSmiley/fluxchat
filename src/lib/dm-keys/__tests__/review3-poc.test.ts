// Third adversarial review of the DM keys (2026-12-07, ae8afdd). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type { KeyBackup, KeyBackupWrite } from "@/lib/api/dmKeys.js";
import { decrypt, deriveDMKey } from "@/lib/crypto.js";
import { DMKeyAccount, type DMKeysApi } from "../account.js";
import { LinkRequester, LinkResponder, type LinkMessage } from "../link.js";
import { importPrivate, importPublic, keyId, parseWireKey, randomBytes, toWireKey } from "../primitives.js";
import { generateRecoveryKey } from "../recovery-key.js";
import { newStoredKey, sealRing, type Ring, type StoredKey } from "../ring.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** The conversation key the holder of `privateKey` shares with whoever has `wirePublic`. */
async function conversationKey(privateKey: StoredKey, wirePublic: string): Promise<CryptoKey> {
  return deriveDMKey(await importPrivate(privateKey.privateKey), await importPublic(parseWireKey(wirePublic)!), DM);
}

const readOrNull = (ciphertext: string, key: CryptoKey) => decrypt(ciphertext, key).catch(() => null);

describe("review 3 PoCs", () => {
  it("R3-1. a new computer takes a backup key from whoever answers its link request first: a server in the middle gives it a ring of its own, with nothing typed anywhere, and reads what it sends", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();

    // Alice's new laptop is signed in, can't open the backup, and asks to be linked. The server
    // relays the request to nobody: it answers it itself, as "another computer of Alice's".
    // To this one session only it serves a backup of its own making: an account key and a backup
    // key only it knows. Everything else (Bob's keys, Alice's computers) is the real server's.
    const backups = server.user("alice").backups;
    const real = backups[backups.length - 1];
    const evil = await newStoredKey();
    const evilBackupKey = randomBytes(32);
    const version = real.version + 1;
    const ring: Ring = {
      v: 1, userId: "alice", current: await keyId(evil.publicKey), keys: [evil], devices: [], removedDevices: [], contacts: {},
      conversationKeys: {},
    };
    const served: KeyBackup[] = [...server.user("alice").backups];
    const honest = server.apiFor("alice");
    let lying = false;
    const api: DMKeysApi = {
      ...honest,
      getKeyBackup: async (v) => {
        if (!lying) return honest.getKeyBackup(v);
        const found = v === undefined ? served[served.length - 1] : served.find((b) => b.version === v);
        return { backup: found ?? null };
      },
      listKeyBackups: async () => ({ versions: [...served].reverse().map(({ version: n, sealedKey, createdAt }) => ({ version: n, sealedKey, createdAt })) }),
      putKeyBackup: async (w: KeyBackupWrite) => {
        if (!lying) return honest.putKeyBackup(w);
        const n = w.expectedVersion + 1;
        served.push({ version: n, publicKey: w.publicKey, sealedKey: w.sealedKey, deviceKeys: w.deviceKeys, data: w.data, createdAt: new Date().toISOString(), writer: w.writer, signature: w.signature });
        return { version: n };
      },
    };
    const laptop = new DMKeyAccount("alice", api, new IDBFactory(), async () => ({ name: "New laptop", platform: "macOS", fingerprint: null }));
    await laptop.start();
    await server.settle();
    expect(laptop.mode).toBe("locked");

    lying = true;
    served.push({
      version, publicKey: toWireKey(evil.publicKey), sealedKey: real.sealedKey, deviceKeys: {}, data: await sealRing(ring, evilBackupKey, version),
      createdAt: new Date().toISOString(), writer: null, signature: null,
    });
    const inbox: { message: LinkMessage }[] = [];
    const requester = new LinkRequester((message) => inbox.push({ message }), "alice");
    await requester.start();
    const request = inbox.shift()!.message as Extract<LinkMessage, { kind: "request" }>;
    // The server, as connection 99, accepts it with a temporary key of its own.
    const server99 = new LinkResponder((message) => inbox.push({ message }), "alice", 1, request);
    await server99.accept();
    const accept = inbox.shift()!.message as Extract<LinkMessage, { kind: "accept" }>;
    const shown = await requester.accepted(99, accept.publicKey);
    await server99.revealed(1, (inbox.shift()!.message as Extract<LinkMessage, { kind: "reveal" }>).publicKey);
    // Nobody typed the code anywhere: the server works it out from the keys it chose.
    await server99.confirm({ backupKey: evilBackupKey, version }, shown!);
    const payload = inbox.shift()!.message as Extract<LinkMessage, { kind: "payload" }>;
    const handed = await requester.received(99, payload.sealed);
    const joined = await laptop.joinWithBackupKey(new Uint8Array(handed.backupKey), handed.version).then(() => "linked", (e: Error) => e.message);

    // The Mac never saw a request; no code was typed on it. Yet the laptop says "This computer is
    // linked" (LinkDialog) and sends from the server's account key, which the server opens.
    const sealed = await laptop.encrypt(DM, "bob", "my new address is 12 Elm St").catch(() => null);
    const serverRead = sealed ? await readOrNull(sealed, await conversationKey(evil, server.user("bob").current!)) : null;
    expect({ joined, mode: laptop.mode, sendKeyIsTheServers: laptop.ring?.current === ring.current, serverRead })
      .toEqual({ joined: expect.anything(), mode: "locked", sendKeyIsTheServers: false, serverRead: null });
  });
});
