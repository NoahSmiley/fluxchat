// Notes to yourself through the app's own stores (docs/E2EE.md, "Notes to yourself"): this computer
// runs the real DM store, DM keys store and key account against the fake server
// (src/lib/dm-keys/__tests__/fake-server.ts), beside another computer of the same account. The notes
// are listed, opened, sent and read here and there, also after the other computer rotates the
// account's key, and a note sealed before this computer heard of a rotation is refused and said so.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type { DMChannel, DMMessage, WSServerEvent } from "@/types/shared.js";
import type { DMKeysApi } from "@/lib/dm-keys/account.js";
import { messageHeader } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { Computer } from "@/lib/dm-keys/__tests__/computers.js";
import { FakeServer } from "@/lib/dm-keys/__tests__/fake-server.js";

const env = vi.hoisted(() => ({
  server: null as unknown as import("@/lib/dm-keys/__tests__/fake-server.js").FakeServer,
  /** This computer's session with the server. */
  session: null as unknown as DMKeysApi,
  /** The vault key Athion holds for Alice: what her password opens. */
  vault: "",
  handlers: [] as ((event: WSServerEvent) => unknown)[],
  /** Whether the gateway is up: events reach this computer. */
  online: true,
}));

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys } = await import("./password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fakeKeys) };
});
vi.mock("@/lib/dm-keys/device.js", () => ({ deviceInfo: async () => ({ name: "This Mac", platform: "macOS", fingerprint: null }) }));
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    send: (event: { type: string }) => sendOverGateway(event),
    on: (handler: (event: WSServerEvent) => unknown) => {
      env.handlers.push(handler);
      return () => {};
    },
    onConnect: () => () => {},
    getStatus: () => "open",
    onStatus: () => () => {},
  },
}));
vi.mock("@/lib/api/index.js", async (original) => {
  const { SALT, KDF, vaultFor } = await import("./password-fakes.js");
  const via = <K extends keyof DMKeysApi>(name: K) => (...args: Parameters<DMKeysApi[K]>) => (env.session[name] as (...a: unknown[]) => unknown)(...args);
  const channel = (id: string, other: string): DMChannel => ({ id, otherUser: { id: other, username: other, image: null }, createdAt: "2026-12-01T00:00:00Z" });
  const listed = () => [...env.server.dms].filter(([, pair]) => pair.includes("alice")).map(([id, [a, b]]) => channel(id, a === "alice" ? b : a));
  const messages = (dm: string) => ({ items: env.server.messages.filter((m) => m.dmChannelId === dm), hasMore: false, cursor: null });
  return {
    ...(await original<typeof import("@/lib/api/index.js")>()),
    setPublicKey: via("setPublicKey"), getPublicKey: via("getPublicKey"), getPublicKeys: via("getPublicKeys"), getKeyBackup: via("getKeyBackup"),
    listKeyBackups: via("listKeyBackups"), putKeyBackup: via("putKeyBackup"), touchDevice: via("touchDevice"), listDevices: via("listDevices"),
    sessionHash: via("sessionHash"), shareKeys: via("shareKeys"), getKeyShares: via("getKeyShares"),
    getDMChannels: vi.fn(async () => listed()),
    createDM: vi.fn(async (userId: string) => {
      const found = listed().find((d) => d.otherUser.id === userId);
      if (found) return found;
      const id = userId === "alice" ? "dm-aa" : `dm-a-${userId}`;
      env.server.dm(id, "alice", userId);
      return channel(id, userId);
    }),
    getDMMessages: vi.fn(async (dm: string) => messages(dm)),
    searchDMMessages: vi.fn(async (dm: string) => ({ items: messages(dm).items })),
    passwordPrelogin: vi.fn(async () => ({ salt: SALT, kdf: KDF })),
    passwordConfirm: vi.fn(async () => ({ vault: { dmVault: await vaultFor(env.vault, PASSWORD), epoch: 0 } })),
    passwordVaultStatus: vi.fn(async () => ({ epoch: 0, vault: true })),
  };
});

const PASSWORD = "correct horse battery staple";

/** What the gateway does with what this computer sends: a DM or note to the fake server, answered as the real gateway answers. */
function sendOverGateway(event: { type: string }): boolean {
  if (event.type !== "send_dm") return true;
  const { dmChannelId, ciphertext, id } = event as unknown as { dmChannelId: string; ciphertext: string; id?: string };
  const [a, b] = env.server.dms.get(dmChannelId)!;
  const stored = a === b ? env.server.sendNote("alice", dmChannelId, ciphertext, id) : Promise.resolve(env.server.sendDm("alice", dmChannelId, ciphertext, 1, false, id));
  void stored.then(
    (message) => deliver({ type: "dm_message", message }),
    (e: Error) => deliver({ type: "error", message: e.message, nonce: id }),
  );
  return true;
}

function deliver(event: WSServerEvent) {
  if (env.online) for (const handler of env.handlers) void handler(event);
}

import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { isNotes, useDMStore } from "@/stores/dm/index.js";

const NOTES = "dm-aa";
const initialDM = useDMStore.getState();

/** The other computer of Alice's, set up first; this one signs in and enters her password. */
async function world(): Promise<{ server: FakeServer; mac: Computer }> {
  const server = new FakeServer();
  env.server = server;
  server.dm("dm-ab", "alice", "bob");
  env.vault = newVaultKey();
  const mac = new Computer(server, "Mac");
  await mac.signIn("alice");
  await mac.account.setUp(env.vault);
  await server.settle();
  env.session = server.apiFor("alice");
  server.connect("alice", (event) => deliver(event as WSServerEvent));
  await useCryptoStore.getState().initialize();
  expect(useCryptoStore.getState().mode).toBe("locked");
  expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
  await server.settle();
  expect(useCryptoStore.getState().mode).toBe("ready");
  return { server, mac };
}

const decrypted = (message: DMMessage) => useDMStore.getState().decrypted[message.id];

beforeEach(() => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  env.online = true;
  localStorage.clear();
  useCryptoStore.getState().reset();
  useDMStore.setState(initialDM, true);
  useAuthStore.setState({ user: { id: "alice", email: "alice@example.com", username: "alice" } });
});

describe("notes to yourself, through the stores", () => {
  it("are made once, listed with you as the other person, and read and written here and on her other computer", async () => {
    const { server, mac } = await world();
    // Opened from the card or the list: made the first time, then the same one.
    await useDMStore.getState().openDM("alice");
    await useDMStore.getState().openDM("alice");
    const notes = useDMStore.getState().dmChannels.filter((d) => isNotes(d, "alice"));
    expect(notes.map((d) => d.id)).toEqual([NOTES]);
    expect(useDMStore.getState().activeDMChannelId).toBe(NOTES);
    await useDMStore.getState().loadDMChannels();
    expect(useDMStore.getState().dmChannels.map((d) => d.otherUser.id).sort()).toEqual(["alice", "bob"]);

    // A note from the Mac shows here; one from here shows there.
    const fromMac = await mac.send(NOTES, "alice", "from the Mac");
    await useDMStore.getState().selectDM("dm-ab");
    await useDMStore.getState().selectDM(NOTES);
    await vi.waitFor(() => expect(decrypted(fromMac)).toBe("from the Mac"));
    await useDMStore.getState().sendDM("from this computer");
    await vi.waitFor(() => expect(useDMStore.getState().dmMessages).toHaveLength(2));
    const fromHere = useDMStore.getState().dmMessages[1];
    expect(useDMStore.getState().dmError).toBeNull();
    await vi.waitFor(() => expect(decrypted(fromHere)).toBe("from this computer"));
    expect(await mac.read(fromHere, "alice")).toBe("from this computer");
    // Searched here, where the text is.
    await useDMStore.getState().searchDMMessages("this computer");
    expect(useDMStore.getState().dmSearchResults?.map((m) => m.id)).toEqual([fromHere.id]);
    // Nothing about her own key as a contact's.
    expect(useCryptoStore.getState().notices).toEqual({});
    expect(await useCryptoStore.getState().safetyCodeFor("alice")).toBeNull();
    expect(server.shares).toEqual([]);
  });

  it("read after the other computer rotates the account's key, and are written with the new key", async () => {
    const { server, mac } = await world();
    await useDMStore.getState().openDM("alice");
    await useDMStore.getState().sendDM("before the rotation");
    await vi.waitFor(() => expect(useDMStore.getState().dmMessages).toHaveLength(1));
    const before = useDMStore.getState().dmMessages[0];
    const oldKey = messageHeader(before.ciphertext)!.from;

    // The Mac gets her new password after a change elsewhere: a new account key, every computer kept.
    const version = useCryptoStore.getState().keysVersion;
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    const newKey = mac.account.ring!.current;
    expect(newKey).not.toBe(oldKey);
    // This computer hears of it, takes it in, and decrypts the open conversation again.
    await vi.waitFor(() => expect(useCryptoStore.getState().keysVersion).toBeGreaterThan(version));
    await useDMStore.getState().sendDM("after the rotation");
    await vi.waitFor(() => expect(useDMStore.getState().dmMessages).toHaveLength(2));
    const after = useDMStore.getState().dmMessages[1];
    expect(messageHeader(after.ciphertext)!.from).toBe(newKey);
    await vi.waitFor(() => expect(decrypted(after)).toBe("after the rotation"));
    expect(decrypted(before)).toBe("before the rotation");
    expect(await mac.read(before, "alice")).toBe("before the rotation");
    expect(await mac.read(after, "alice")).toBe("after the rotation");

    // Opened again from the server's copy, both read here.
    useDMStore.setState({ decrypted: {} });
    await useDMStore.getState().selectDM("dm-ab");
    await useDMStore.getState().selectDM(NOTES);
    await vi.waitFor(() => expect([decrypted(before), decrypted(after)]).toEqual(["before the rotation", "after the rotation"]));
  });

  it("one sealed before this computer heard of a rotation is refused, and the conversation says so", async () => {
    const { server, mac } = await world();
    await useDMStore.getState().openDM("alice");
    // The rotation's news doesn't reach this computer (its connection was down then).
    env.online = false;
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    env.online = true;
    await useDMStore.getState().sendDM("sealed with the old key");
    await vi.waitFor(() => expect(useDMStore.getState().dmError).toMatch(/^Not sent: your account's key changed just now/));
    expect(server.refusedNotes).toBe(1);
    expect(server.messages.filter((m) => m.dmChannelId === NOTES)).toEqual([]);
    // Once it has the new key (its next connection), it sends.
    useDMStore.getState().clearDmError();
    await useCryptoStore.getState().retry();
    await server.settle();
    await useDMStore.getState().sendDM("sent again");
    await vi.waitFor(() => expect(useDMStore.getState().dmMessages).toHaveLength(1));
    const sent = useDMStore.getState().dmMessages[0];
    expect(messageHeader(sent.ciphertext)!.from).toBe(mac.account.ring!.current);
    expect(await mac.read(sent, "alice")).toBe("sent again");
  });
});
