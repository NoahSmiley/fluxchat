// CallE2EE instances on the real WASM core, through an in-test relay that follows the server
// rules in docs/E2EE.md.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { E2EEServerEvent } from "@/types/shared.js";
import { generateIdentity, identityFingerprint, initSync } from "../pkg/flux_e2ee.js";
import { CallE2EE, keyIndex, type E2EEState, type FramePurpose, type KeySink } from "../call";
import { TestRelay, type RelayOptions } from "./relay";

const CHANNEL = "voice-1";
const PURPOSES: FramePurpose[] = ["voice", "screen"];

beforeAll(() => {
  const wasm = join(dirname(fileURLToPath(import.meta.url)), "../pkg/flux_e2ee_bg.wasm");
  initSync({ module: readFileSync(wasm) });
});

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** One app instance in the call: its CallE2EE and everything it handed its KeySink. */
class Client {
  readonly e2ee: CallE2EE;
  readonly identity = generateIdentity();
  readonly remote = new Map<string, string>();
  readonly own = new Map<string, string>();
  /** Every setOwnKey, with the event being processed when it happened. */
  readonly ownSets: { purpose: FramePurpose; index: number; during: E2EEServerEvent | null }[] = [];
  readonly states: E2EEState[] = [];
  private processing: E2EEServerEvent | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    relay: TestRelay,
    readonly userId: string,
  ) {
    const keys: KeySink = {
      setRemoteKey: (purpose, identity, index, key) => {
        this.remote.set(`${purpose}|${identity}|${index}`, hex(key));
      },
      setOwnKey: (purpose, index, key) => {
        this.own.set(`${purpose}|${index}`, hex(key));
        this.ownSets.push({ purpose, index, during: this.processing });
      },
    };
    const send = relay.connect(userId, (event) => this.deliver(event));
    this.e2ee = new CallE2EE({ channelId: CHANNEL, selfUserId: userId, identity: this.identity, send, keys });
    this.e2ee.subscribe((status) => this.states.push(status.state));
  }

  private deliver(event: E2EEServerEvent): void {
    this.chain = this.chain.then(async () => {
      this.processing = event;
      this.e2ee.handle(event);
      await this.e2ee.settled();
      this.processing = null;
    });
  }

  idle(): Promise<void> {
    return this.chain.then(() => this.e2ee.settled());
  }

  get fingerprint(): string {
    return identityFingerprint(this.identity);
  }
}

function relay(opts: Partial<RelayOptions> = {}): TestRelay {
  return new TestRelay(CHANNEL, { executeAfterMs: 150, reproposeAfterMs: 400, ...opts });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the relay and every client have nothing left to do. */
async function settle(r: TestRelay, clients: Client[]): Promise<void> {
  const deadline = Date.now() + 4000;
  let quietRounds = 0;
  while (quietRounds < 2) {
    if (Date.now() > deadline) throw new Error("the call never settled");
    await Promise.all(clients.map((c) => c.idle()));
    await sleep(5);
    quietRounds = r.idle ? quietRounds + 1 : 0;
  }
}

/** Same epoch, call code and roster everywhere; everyone holds everyone else's current key. */
function expectAgreement(clients: Client[]): void {
  const reference = clients[0].e2ee.status;
  expect(reference.epoch).not.toBeNull();
  const index = keyIndex(reference.epoch!);
  const roster = clients.map((c) => ({ userId: c.userId, fingerprint: c.fingerprint })).sort((a, b) => a.userId.localeCompare(b.userId));
  for (const c of clients) {
    const status = c.e2ee.status;
    expect(status.state, c.userId).toBe("encrypted");
    expect(status.epoch, c.userId).toBe(reference.epoch);
    expect(status.callCode, c.userId).toBe(reference.callCode);
    expect(status.callCode).toMatch(/^\d{5}( \d{5}){5}$/);
    expect([...status.roster].sort((a, b) => a.userId.localeCompare(b.userId)), c.userId).toEqual(roster);
  }
  const ownKeys = new Set<string>();
  for (const sender of clients) {
    for (const purpose of PURPOSES) {
      const key = sender.own.get(`${purpose}|${index}`);
      expect(key, `${sender.userId} ${purpose}`).toBeDefined();
      ownKeys.add(key!);
      for (const receiver of clients) {
        if (receiver === sender) continue;
        expect(receiver.remote.get(`${purpose}|${sender.userId}|${index}`), `${receiver.userId} <- ${sender.userId} ${purpose}`).toBe(key);
      }
    }
  }
  expect(ownKeys.size).toBe(clients.length * PURPOSES.length);
}

/** Own keys are set only on e2ee_execute for their epoch, or on creating the group (epoch 0). */
function expectOwnKeysOnlyAtExecute(clients: Client[]): void {
  for (const c of clients) {
    expect(c.ownSets.length, c.userId).toBeGreaterThan(0);
    for (const set of c.ownSets) {
      const during = set.during;
      const ok =
        (during?.type === "e2ee_execute" && keyIndex(during.epoch) === set.index) ||
        (during?.type === "e2ee_create" && set.index === 0);
      expect(ok, `${c.userId} set its ${set.purpose} key ${set.index} during ${JSON.stringify(during?.type)}`).toBe(true);
    }
  }
}

function corrupt(b64: string): string {
  const bytes = Buffer.from(b64, "base64");
  bytes[bytes.length - 20] ^= 0x5a;
  return bytes.toString("base64");
}

describe("CallE2EE through the relay", () => {
  it("brings four members in and one out with the same epoch, code and keys everywhere", async () => {
    const r = relay();
    const alice = new Client(r, "alice");
    await settle(r, [alice]);
    expect(alice.e2ee.status).toMatchObject({ state: "encrypted", epoch: 0 });
    expect(alice.ownSets.map((s) => s.during?.type)).toEqual(["e2ee_create", "e2ee_create"]);

    const joiners = ["bob", "carol", "dave"].map((u) => new Client(r, u));
    const all = [alice, ...joiners];
    await settle(r, all);
    // bob's add went out alone; carol and dave waited and went out together.
    expect(alice.e2ee.status.epoch).toBe(2);
    expectAgreement(all);
    // alice and bob both answered the second proposals; one commit won, the other was dropped.
    const contested = [...r.commits.values()].filter((c) => new Set(c.senders).size > 1);
    expect(contested.length).toBeGreaterThan(0);
    for (const j of joiners) expect(j.states[j.states.length - 1]).toBe("encrypted");

    r.leave("dave");
    joiners[2].e2ee.dispose();
    const stay = [alice, joiners[0], joiners[1]];
    await settle(r, stay);
    expect(alice.e2ee.status.epoch).toBe(3);
    expectAgreement(stay);
    expectOwnKeysOnlyAtExecute(all);
    expect(all.flatMap((c) => c.states)).not.toContain("failed");
  });

  it("adds back a member that could not process a commit (reset)", async () => {
    let breakCarol = false;
    const r = relay({
      tamper: (to, event) => {
        if (breakCarol && to === "carol" && event.type === "e2ee_commit") {
          breakCarol = false;
          return { ...event, commit: corrupt(event.commit) };
        }
        return event;
      },
    });
    const members = ["alice", "bob", "carol"].map((u) => new Client(r, u));
    await settle(r, members);
    expectAgreement(members);
    const carol = members[2];
    const before = carol.e2ee.status.epoch!;

    breakCarol = true;
    const dave = new Client(r, "dave");
    const all = [...members, dave];
    await settle(r, all);

    expect(r.received.filter((e) => e.event.type === "e2ee_reset").map((e) => e.from)).toEqual(["carol"]);
    // carol was encrypted, dropped to securing for the reset, and came back.
    const fell = carol.states.indexOf("securing", carol.states.indexOf("encrypted"));
    expect(fell).toBeGreaterThan(0);
    expect(carol.states.slice(fell)).toContain("encrypted");
    expect(carol.states[carol.states.length - 1]).toBe("encrypted");
    // dave's add, then carol's remove-and-add.
    expect(alice(all).e2ee.status.epoch).toBe(before + 2);
    expectAgreement(all);
    expectOwnKeysOnlyAtExecute(all);
  });

  it("re-adds a joiner whose welcome was broken", async () => {
    let breakWelcome = true;
    const r = relay({
      tamper: (to, event) => {
        if (breakWelcome && event.type === "e2ee_welcome" && to === "carol") {
          breakWelcome = false;
          return { ...event, welcome: corrupt(event.welcome) };
        }
        return event;
      },
    });
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u));
    await settle(r, all);
    expect(r.received.filter((e) => e.event.type === "e2ee_reset").map((e) => e.from)).toEqual(["carol"]);
    expectAgreement(all);
    expectOwnKeysOnlyAtExecute(all);
  });

  it("answers re-sent proposals with the same commit when the first ones were lost", async () => {
    const r = relay({ loseFirstCommitsAt: [1], reproposeAfterMs: 60 });
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u));
    await settle(r, all);
    const atOne = r.received.filter((e) => e.event.type === "e2ee_commit" && e.event.epoch === 1);
    const senders = new Set(atOne.map((e) => e.from));
    expect(atOne.length).toBeGreaterThan(senders.size);
    for (const sender of senders) {
      const sent = atOne.filter((e) => e.from === sender).map((e) => (e.event.type === "e2ee_commit" ? e.event.commit : ""));
      expect(new Set(sent).size, sender).toBe(1);
    }
    expectAgreement(all);
    expectOwnKeysOnlyAtExecute(all);
  });

  it("starts over when everyone leaves mid-change, and ignores other channels", async () => {
    // alice never sees the proposals, so bob's add is stuck in flight when she leaves.
    const r = relay({ tamper: (to, event) => (to === "alice" && event.type === "e2ee_proposals" ? null : event) });
    const alice = new Client(r, "alice");
    await settle(r, [alice]);
    const codeAlone = alice.e2ee.status.callCode;
    alice.e2ee.handle({ type: "e2ee_create", channelId: "another" });
    await alice.idle();
    expect(alice.e2ee.status.callCode).toBe(codeAlone);

    const pair = ["bob", "carol"].map((u) => new Client(r, u));
    await sleep(30);
    expect(r.idle).toBe(false);
    r.leave("alice");
    alice.e2ee.dispose();
    await settle(r, pair);
    expectAgreement(pair);
    expect(pair[0].e2ee.status.epoch).toBe(1);
    expect(r.received.some((e) => e.from === "alice" && e.event.type === "e2ee_commit")).toBe(false);
    expectOwnKeysOnlyAtExecute(pair);
  });
});

function alice(clients: Client[]): Client {
  return clients.find((c) => c.userId === "alice")!;
}
