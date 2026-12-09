// CallE2EE instances on the real WASM core, through an in-test relay that follows the server
// rules in docs/E2EE.md.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { E2EEServerEvent } from "@/types/shared.js";
import { generateIdentity, identityFingerprint, initSync } from "../pkg/flux_e2ee.js";
import { CallE2EE, keyIndex, rosterShrank, type E2EEState, type FramePurpose, type KeySchedule, type KeySink } from "../call";
import type { FrameGroup } from "../verified-frames";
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
  readonly ownSets: { purpose: FramePurpose; index: number; during: E2EEServerEvent | null; at: number }[] = [];
  /** Every setGroup: the newest epoch, its members and live epochs (null: no group), and when. */
  readonly groups: { group: FrameGroup | null; at: number }[] = [];
  readonly states: E2EEState[] = [];
  /** Everything the sink was told, in order: "group:<epoch>:<members>", "group:none", "drop", "own:<index>", "remote:<identity>:<index>". */
  readonly trail: string[] = [];
  private processing: E2EEServerEvent | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    relay: TestRelay,
    readonly userId: string,
    options: { schedule?: Partial<KeySchedule> } = {},
  ) {
    const keys: KeySink = {
      setRemoteKey: (purpose, identity, index, key) => {
        this.remote.set(`${purpose}|${identity}|${index}`, hex(key));
        if (purpose === "voice") this.trail.push(`remote:${identity}:${index}`);
      },
      setOwnKey: (purpose, index, key) => {
        this.own.set(`${purpose}|${index}`, hex(key));
        this.ownSets.push({ purpose, index, during: this.processing, at: Date.now() });
        if (purpose === "voice") this.trail.push(`own:${index}`);
      },
      setGroup: (group) => {
        this.groups.push({ group, at: Date.now() });
        this.trail.push(group ? `group:${group.epoch}:${[...group.members].sort().join(",")}` : "group:none");
      },
      dropOwnKey: () => {
        this.trail.push("drop");
      },
    };
    const send = relay.connect(userId, (event) => this.deliver(event));
    this.e2ee = new CallE2EE({ channelId: CHANNEL, selfUserId: userId, identity: this.identity, send, keys, ...options });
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

describe("who is heard, and what this client sends with, as the group moves", () => {
  it("tells the sink each epoch's group before its keys, and nobody while out of it", async () => {
    const r = relay();
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u));
    await settle(r, all);
    const [a] = all;
    // Out of any group until the first epoch: no own key, nobody heard.
    expect(a.trail.slice(0, 2)).toEqual(["group:none", "drop"]);
    const epoch = a.e2ee.status.epoch!;
    const told = a.trail.indexOf(`group:${epoch}:alice,bob,carol`);
    expect(told).toBeGreaterThan(0);
    expect(a.trail.indexOf(`remote:bob:${keyIndex(epoch)}`)).toBeGreaterThan(told);

    // carol leaves: the next epoch's group is without her, before anyone's new key goes in.
    r.leave("carol");
    all[2].e2ee.dispose();
    await settle(r, all.slice(0, 2));
    const after = a.e2ee.status.epoch!;
    expect(after).toBe(epoch + 1);
    const without = a.trail.indexOf(`group:${after}:alice,bob`);
    expect(without).toBeGreaterThan(told);
    expect(a.trail.indexOf(`remote:bob:${keyIndex(after)}`)).toBeGreaterThan(without);
    // Leaving drops carol's own key and clears her group.
    expect(all[2].trail.slice(-2)).toEqual(["group:none", "drop"]);
  });

  it("drops its own key and hears nobody while it resets, then sends with the new group's key", async () => {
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
    const carol = members[2];
    const before = carol.trail.length;
    breakCarol = true;
    const dave = new Client(r, "dave");
    await settle(r, [...members, dave]);

    const since = carol.trail.slice(before);
    const out = since.indexOf("group:none");
    expect(out).toBeGreaterThanOrEqual(0);
    expect(since[out + 1]).toBe("drop");
    // Back in: a group, then its own key at the epoch's index, and nothing sent with the old one between.
    const epoch = carol.e2ee.status.epoch!;
    expect(since.slice(out + 2)).toContain(`own:${keyIndex(epoch)}`);
    expect(since.slice(out + 2).filter((t) => t.startsWith("own:"))).toEqual([`own:${keyIndex(epoch)}`]);
    expectAgreement([...members, dave]);
  });

  // The key schedule (docs/E2EE.md, "The key schedule"), shortened: 1000 ms to the execute
  // deadline, 300 after a shrink, 400 to retire the X before.
  const SCHEDULE = { executeDeadlineMs: 1000, shrinkDeadlineMs: 300, retireAfterMs: 400 };
  const voiceSets = (c: Client, since: number) => c.ownSets.filter((s) => s.purpose === "voice" && s.at >= since);
  const groupsSince = (c: Client, since: number) => c.groups.filter((g) => g.group && g.at >= since).map((g) => ({ ...g, group: g.group! }));
  /** The live epochs in effect at `at`: the last group told at or before it. */
  const liveAt = (c: Client, at: number) => {
    const told = c.groups.filter((g) => g.at <= at);
    return told[told.length - 1]?.group?.liveEpochs ?? [];
  };

  it("executes the newest held epoch at a deadline that churn never moves, when the server withholds every execute", async () => {
    let withhold = false;
    const r = relay({ tamper: (_to, event) => (withhold && event.type === "e2ee_execute" ? null : event) });
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u, { schedule: SCHEDULE }));
    await settle(r, all);
    const x = all[0].e2ee.status.epoch!;
    withhold = true;
    const start = Date.now();
    // Self-update commits every 250 ms: each epoch arrives before the deadline would.
    const churn = setInterval(() => r.forceEmptyChange(), 250);
    await sleep(1500);
    clearInterval(churn);
    await Promise.all(all.map((c) => c.idle()));
    for (const c of all) {
      const entered = groupsSince(c, start).find((g) => g.group.epoch > x)!;
      const [switched] = voiceSets(c, start);
      expect(switched, `${c.userId} never sent with a newer key`).toBeDefined();
      // Anchored at the first epoch after X, whatever came after it.
      expect(switched.at - entered.at, c.userId).toBeGreaterThanOrEqual(SCHEDULE.executeDeadlineMs - 30);
      expect(switched.at - entered.at, c.userId).toBeLessThan(SCHEDULE.executeDeadlineMs + 250);
      // Not on an execute (none came): the deadline's, with the newest epoch held then.
      expect(switched.during, c.userId).toBeNull();
      const before = c.groups.filter((g) => g.group && g.at <= switched.at);
      const newest = before[before.length - 1].group!;
      expect(switched.index, c.userId).toBe(keyIndex(newest.epoch));
      for (const g of groupsSince(c, start)) expect(g.group.liveEpochs.length, c.userId).toBeLessThanOrEqual(2);
    }
    expect(all[0].e2ee.status.epoch! - x).toBeGreaterThanOrEqual(4);
  });

  it("after someone leaves, stops sending with and accepting the key they hold within the shrink deadline, through churn", async () => {
    let withhold = false;
    const r = relay({ tamper: (_to, event) => (withhold && event.type === "e2ee_execute" ? null : event) });
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u, { schedule: SCHEDULE }));
    await settle(r, all);
    const x = all[0].e2ee.status.epoch!;
    withhold = true;
    const start = Date.now();
    r.leave("carol");
    all[2].e2ee.dispose();
    const churn = setInterval(() => r.forceEmptyChange(), 100);
    await sleep(900);
    clearInterval(churn);
    for (const c of all.slice(0, 2)) {
      await c.idle();
      const shrunk = groupsSince(c, start).find((g) => g.group.epoch > x && !g.group.members.includes("carol"))!;
      expect(shrunk, c.userId).toBeDefined();
      const [switched] = voiceSets(c, shrunk.at);
      expect(switched, `${c.userId} kept sending with carol's key`).toBeDefined();
      expect(switched.at - shrunk.at, c.userId).toBeGreaterThanOrEqual(SCHEDULE.shrinkDeadlineMs - 30);
      expect(switched.at - shrunk.at, c.userId).toBeLessThan(SCHEDULE.shrinkDeadlineMs + 150);
      // The key carol holds is never live past the shrink deadline: she can't pass frames off
      // as a member's under it either.
      for (const g of groupsSince(c, shrunk.at + SCHEDULE.shrinkDeadlineMs + 30)) {
        expect(g.group.liveEpochs, `${c.userId} at epoch ${g.group.epoch}`).not.toContain(x);
      }
      for (const g of groupsSince(c, start)) expect(g.group.liveEpochs.length).toBeLessThanOrEqual(2);
    }
  });

  it("keeps two live epochs while a change goes round and one at rest, the X before retiring after the execute", async () => {
    const r = relay();
    const pair = ["alice", "bob"].map((u) => new Client(r, u, { schedule: SCHEDULE }));
    await settle(r, pair);
    const x = pair[0].e2ee.status.epoch!;
    const start = Date.now();
    const carol = new Client(r, "carol", { schedule: SCHEDULE });
    await settle(r, [...pair, carol]);
    await sleep(SCHEDULE.retireAfterMs + 100);
    for (const c of pair) {
      await c.idle();
      const seen = groupsSince(c, start).map((g) => g.group.liveEpochs);
      // Entering x + 1: x (sent with) and x + 1 (held).
      expect(seen, c.userId).toContainEqual([x, x + 1]);
      for (const live of seen) expect(live.length).toBeLessThanOrEqual(2);
      // At rest: just the executed epoch.
      expect(seen[seen.length - 1], c.userId).toEqual([x + 1]);
      // x went retireAfterMs after the execute, not before.
      const executed = voiceSets(c, start).find((s) => s.index === keyIndex(x + 1))!;
      const retired = groupsSince(c, start).find((g) => g.at > executed.at && !g.group.liveEpochs.includes(x))!;
      expect(retired.at - executed.at).toBeGreaterThanOrEqual(SCHEDULE.retireAfterMs - 30);
    }
  });

  it("retires the key someone who left holds by the shrink deadline, even when the execute came first", async () => {
    const r = relay();
    const all = ["alice", "bob", "carol"].map((u) => new Client(r, u, { schedule: SCHEDULE }));
    await settle(r, all);
    const x = all[0].e2ee.status.epoch!;
    const start = Date.now();
    r.leave("carol");
    all[2].e2ee.dispose();
    await settle(r, all.slice(0, 2));
    await sleep(SCHEDULE.retireAfterMs + 100);
    for (const c of all.slice(0, 2)) {
      const shrunk = groupsSince(c, start).find((g) => g.group.epoch > x)!;
      // The execute came well inside the deadline: 2 s after it would be past it.
      const executed = voiceSets(c, start)[0];
      expect(executed.during?.type, c.userId).toBe("e2ee_execute");
      expect(executed.at - shrunk.at).toBeLessThan(SCHEDULE.shrinkDeadlineMs);
      // Live between the execute and the deadline (frames in flight), gone at it.
      expect(liveAt(c, executed.at), c.userId).toContain(x);
      expect(liveAt(c, shrunk.at + SCHEDULE.shrinkDeadlineMs + 30), c.userId).not.toContain(x);
    }
  });

  it("drops the X before at once when a newer epoch comes while it retires: never more than two", async () => {
    const r = relay();
    const alice = new Client(r, "alice", { schedule: SCHEDULE });
    await settle(r, [alice]);
    const start = Date.now();
    // bob's add goes out alone; carol and dave wait, and go out the moment it is executed.
    const joiners = ["bob", "carol", "dave"].map((u) => new Client(r, u, { schedule: SCHEDULE }));
    await settle(r, [alice, ...joiners]);
    const seen = groupsSince(alice, start).map((g) => g.group);

    expect(seen.map((g) => g.epoch)).toContain(2);
    for (const g of seen) expect(g.liveEpochs.length, JSON.stringify(g)).toBeLessThanOrEqual(2);
    // Entering 2 while 0 still retired after 1's execute: only 1 (sent with) and 2 (held).
    for (const g of seen.filter((g) => g.epoch === 2)) expect(g.liveEpochs).not.toContain(0);
  });

  it("counts a member's device replaced under the same user id as someone leaving", () => {
    const [a, b, b2, c] = ["a", "b", "x", "c"].map((ch) => ch.repeat(32));
    const executed = [{ userId: "me", fingerprint: a }, { userId: "bob", fingerprint: b }];
    expect(rosterShrank(executed, [...executed, { userId: "carol", fingerprint: c }], "me", a)).toBe(false);
    expect(rosterShrank(executed, [{ userId: "me", fingerprint: a }], "me", a)).toBe(true);
    // bob's device b held X's keys; b2 under his id doesn't make b any less gone.
    expect(rosterShrank(executed, [{ userId: "me", fingerprint: a }, { userId: "bob", fingerprint: b2 }], "me", a)).toBe(true);
    // Another device under our own id that held X and left counts too; our own leaf doesn't.
    expect(rosterShrank([...executed, { userId: "me", fingerprint: b2 }], executed, "me", a)).toBe(true);
    expect(rosterShrank(executed, [{ userId: "bob", fingerprint: b }], "me", a)).toBe(false);
  });

  it("resets when the group executed an epoch it never entered (a lost commit)", async () => {
    let loseCommit = false;
    const r = relay({
      tamper: (to, event) => {
        if (loseCommit && to === "bob" && event.type === "e2ee_commit") {
          loseCommit = false;
          return null;
        }
        return event;
      },
    });
    const pair = ["alice", "bob"].map((u) => new Client(r, u));
    await settle(r, pair);
    loseCommit = true;
    const carol = new Client(r, "carol");
    await settle(r, [...pair, carol]);
    expect(r.received.filter((e) => e.event.type === "e2ee_reset").map((e) => e.from)).toEqual(["bob"]);
    expect(pair[1].trail).toContain("drop");
    expectAgreement([...pair, carol]);
  });
});

function alice(clients: Client[]): Client {
  return clients.find((c) => c.userId === "alice")!;
}
