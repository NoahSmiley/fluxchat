// An in-test stand-in for the server relay (docs/E2EE.md, "How a change happens"): members
// as of the last accepted commit, the epoch, waiting adds and removes, one change in flight,
// first commit wins, a ready barrier with a timeout, re-proposal when no commit comes. Every
// hop is a separate task, and each connection keeps its order, like a WebSocket.
import type { E2EEClientEvent, E2EEServerEvent } from "@/types/shared.js";

type Add = { userId: string; keyPackage: string };

interface Change {
  epoch: number;
  add: Add[];
  remove: string[];
  committed: boolean;
  ready: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface RelayOptions {
  /** e2ee_execute this long after the commit if not everyone is ready (1.5 s in the doc). */
  executeAfterMs: number;
  /** Proposals again this long after sending them if no commit came (3 s in the doc). */
  reproposeAfterMs: number;
  /** Rewrites (or drops, with null) an event to a client. */
  tamper?: (to: string, event: E2EEServerEvent) => E2EEServerEvent | null;
  /** Ignores every commit for these epochs until the proposals have been re-sent once. */
  loseFirstCommitsAt?: number[];
}

export class TestRelay {
  members: string[] = [];
  epoch = 0;
  readonly received: { from: string; event: E2EEClientEvent }[] = [];
  /** Senders of every e2ee_commit per epoch, and whose commit won. */
  readonly commits = new Map<number, { senders: string[]; winner: string }>();
  private readonly waitingAdds = new Map<string, string>();
  private readonly waitingRemoves = new Set<string>();
  private change: Change | null = null;
  private readonly clients = new Map<string, (event: E2EEServerEvent) => void>();
  private readonly lossesLeft: Set<number>;
  private inTransit = 0;

  constructor(
    private readonly channelId: string,
    private readonly opts: RelayOptions,
  ) {
    this.lossesLeft = new Set(opts.loseFirstCommitsAt ?? []);
  }

  connect(userId: string, deliver: (event: E2EEServerEvent) => void): (event: E2EEClientEvent) => void {
    this.clients.set(userId, deliver);
    return (event) => {
      this.inTransit++;
      setTimeout(() => {
        this.inTransit--;
        if (this.clients.has(userId)) this.receive(userId, event);
      }, 0);
    };
  }

  /** Leave, disconnect or move: the user's remove waits, a waiting add of theirs is dropped. */
  leave(userId: string): void {
    this.clients.delete(userId);
    this.waitingAdds.delete(userId);
    const inFlightAdd = this.change?.add.some((a) => a.userId === userId) ?? false;
    if (this.members.includes(userId) || inFlightAdd) this.waitingRemoves.add(userId);
    if (this.members.length > 0 && this.members.every((m) => !this.clients.has(m) || this.waitingRemoves.has(m))) {
      this.endGroup();
    }
    if (this.change?.committed) this.maybeExecute();
    this.pump();
  }

  /**
   * A malicious server's change with nothing in it, sent when nothing else is in flight: every
   * member answers with a self-update commit, so the epoch moves on (churn).
   */
  forceEmptyChange(): void {
    if (this.change || this.members.length === 0) return;
    this.change = { epoch: this.epoch, add: [], remove: [], committed: false, ready: new Set(), timer: null };
    this.propose();
  }

  /** True when nothing is moving: no change in flight or waiting, nothing on the wire. */
  get idle(): boolean {
    return this.change === null && this.waitingAdds.size === 0 && this.waitingRemoves.size === 0 && this.inTransit === 0;
  }

  private receive(from: string, event: E2EEClientEvent): void {
    this.received.push({ from, event });
    switch (event.type) {
      case "e2ee_key_package":
        if (this.members.length === 0 && !this.change) {
          this.members = [from];
          this.epoch = 0;
          this.send(from, { type: "e2ee_create", channelId: this.channelId });
        } else {
          this.waitingAdds.set(from, event.keyPackage);
        }
        return this.pump();
      case "e2ee_reset":
        if (this.members.includes(from)) this.waitingRemoves.add(from);
        this.waitingAdds.set(from, event.keyPackage);
        return this.pump();
      case "e2ee_commit":
        return this.onCommit(from, event);
      case "e2ee_ready": {
        const change = this.change;
        if (change?.committed && event.epoch === this.epoch && this.members.includes(from)) {
          change.ready.add(from);
          this.maybeExecute();
        }
        return;
      }
    }
  }

  private pump(): void {
    if (this.change || this.members.length === 0) return;
    if (this.waitingAdds.size === 0 && this.waitingRemoves.size === 0) return;
    const remove = [...this.waitingRemoves].filter((u) => this.members.includes(u));
    const add = [...this.waitingAdds].map(([userId, keyPackage]) => ({ userId, keyPackage }));
    this.waitingRemoves.clear();
    this.waitingAdds.clear();
    if (this.members.every((m) => remove.includes(m))) {
      // Nobody stays to commit: start over with the first joiner.
      this.members = [];
      for (const a of add) this.waitingAdds.set(a.userId, a.keyPackage);
      return this.startOver();
    }
    this.change = { epoch: this.epoch, add, remove, committed: false, ready: new Set(), timer: null };
    this.propose();
  }

  private propose(): void {
    const change = this.change;
    if (!change || change.committed) return;
    const event: E2EEServerEvent = { type: "e2ee_proposals", channelId: this.channelId, epoch: change.epoch, add: change.add, remove: change.remove };
    for (const m of this.members) if (!change.remove.includes(m)) this.send(m, event);
    change.timer = setTimeout(() => {
      this.lossesLeft.delete(change.epoch);
      this.propose();
    }, this.opts.reproposeAfterMs);
  }

  private onCommit(from: string, event: Extract<E2EEClientEvent, { type: "e2ee_commit" }>): void {
    const change = this.change;
    const entry = this.commits.get(event.epoch) ?? { senders: [], winner: "" };
    entry.senders.push(from);
    this.commits.set(event.epoch, entry);
    if (!change || change.committed || event.epoch !== this.epoch) return;
    if (!this.members.includes(from) || change.remove.includes(from)) return;
    if (this.lossesLeft.has(event.epoch)) return;
    entry.winner = from;
    if (change.timer) clearTimeout(change.timer);

    const staying = this.members.filter((m) => !change.remove.includes(m));
    this.epoch += 1;
    this.members = [...staying, ...change.add.map((a) => a.userId).filter((u) => !staying.includes(u))];
    change.committed = true;
    for (const m of staying) this.send(m, { type: "e2ee_commit", channelId: this.channelId, epoch: this.epoch, commit: event.commit });
    if (event.welcome) {
      for (const a of change.add) this.send(a.userId, { type: "e2ee_welcome", channelId: this.channelId, epoch: this.epoch, welcome: event.welcome });
    }
    // Anyone who left while this change was in flight goes out in the next one.
    for (const m of this.members) if (!this.clients.has(m)) this.waitingRemoves.add(m);
    change.timer = setTimeout(() => this.execute(), this.opts.executeAfterMs);
  }

  private maybeExecute(): void {
    const change = this.change;
    if (!change?.committed) return;
    if (this.members.every((m) => change.ready.has(m) || !this.clients.has(m))) this.execute();
  }

  private execute(): void {
    const change = this.change;
    if (!change) return;
    if (change.timer) clearTimeout(change.timer);
    this.change = null;
    for (const m of this.members) this.send(m, { type: "e2ee_execute", channelId: this.channelId, epoch: this.epoch });
    this.pump();
  }

  private endGroup(): void {
    if (this.change?.timer) clearTimeout(this.change.timer);
    for (const a of this.change?.add ?? []) if (this.clients.has(a.userId)) this.waitingAdds.set(a.userId, a.keyPackage);
    this.change = null;
    this.members = [];
    this.waitingRemoves.clear();
    this.startOver();
  }

  private startOver(): void {
    this.epoch = 0;
    const first = this.waitingAdds.keys().next();
    if (first.done) return;
    this.waitingAdds.delete(first.value);
    this.members = [first.value];
    this.send(first.value, { type: "e2ee_create", channelId: this.channelId });
    this.pump();
  }

  private send(to: string, event: E2EEServerEvent): void {
    const deliver = this.clients.get(to);
    if (!deliver) return;
    const final = this.opts.tamper ? this.opts.tamper(to, event) : event;
    if (!final) return;
    this.inTransit++;
    setTimeout(() => {
      this.inTransit--;
      this.clients.get(to)?.(final);
    }, 0);
  }
}
