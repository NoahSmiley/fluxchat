// Key holders the call doesn't show (docs/E2EE.md, "Hidden holders"): the server adding a
// listener to the call's group, under any user id, has to show up in the call or be flagged.
// The iPhone applies the same rules.
//
// - At every check (the roster or the call's occupants changed, or a grace ran out), a key holder
//   other than this client who isn't among the occupants is flagged at once. The exception is
//   someone leaving: they were an occupant and a holder at the previous check, and have been a
//   holder at every check since. They get LEAVING_GRACE_MS from the check that first saw them
//   gone, for the group to drop them; a holder still there after it is flagged.
// - Blinking out of the roster ends the exception: a former occupant added back while not
//   shown is flagged at once.
// - A user id in the roster more than once (this client's included) is flagged at once.
// - Flags latch: a flagged holder stays in the warning, even after leaving the group, until the
//   person acknowledges it. Acknowledging clears only the ones that are no longer hidden or
//   duplicated; one still there stays.

/** How long a holder who just left the call may stay in the group before being flagged. */
export const LEAVING_GRACE_MS = 4000;

export type HolderFlagReason = "hidden" | "duplicate";

export interface HolderFlag {
  userId: string;
  reason: HolderFlagReason;
}

export interface Holder {
  userId: string;
  fingerprint: string;
}

export class HiddenHolders {
  /** Holders who were also occupants at the previous check. */
  private occupantHolders = new Set<string>();
  /** Holders leaving: when the check first saw them out of the call. */
  private readonly leavingSince = new Map<string, number>();
  private readonly flags = new Map<string, HolderFlagReason>();

  constructor(private readonly selfId: string) {}

  /**
   * A check: `roster` is who holds the keys of the newest epoch (empty without a group),
   * `occupants` who the call shows. Returns the flags now in the warning.
   */
  check(roster: readonly Holder[], occupants: ReadonlySet<string>, now: number): HolderFlag[] {
    const counts = new Map<string, number>();
    for (const { userId } of roster) counts.set(userId, (counts.get(userId) ?? 0) + 1);
    for (const [userId, count] of counts) if (count > 1) this.flag(userId, "duplicate");

    const holders = new Set(counts.keys());
    holders.delete(this.selfId);
    // Not a holder at this check: whatever exception they had is gone.
    for (const userId of [...this.leavingSince.keys()]) if (!holders.has(userId)) this.leavingSince.delete(userId);

    const occupantHolders = new Set<string>();
    for (const userId of holders) {
      if (occupants.has(userId)) {
        occupantHolders.add(userId);
        this.leavingSince.delete(userId);
        continue;
      }
      if (this.occupantHolders.has(userId) && !this.leavingSince.has(userId)) this.leavingSince.set(userId, now);
      const since = this.leavingSince.get(userId);
      if (since === undefined || now - since >= LEAVING_GRACE_MS) this.flag(userId, "hidden");
    }
    this.occupantHolders = occupantHolders;
    return this.current();
  }

  /**
   * The person saw the warning. Clears the flags of anyone who is no longer hidden (a holder out
   * of the call) or duplicated in `roster`; those still are stay flagged.
   */
  acknowledge(roster: readonly Holder[], occupants: ReadonlySet<string>): HolderFlag[] {
    const counts = new Map<string, number>();
    for (const { userId } of roster) counts.set(userId, (counts.get(userId) ?? 0) + 1);
    for (const [userId, reason] of [...this.flags]) {
      const duplicated = (counts.get(userId) ?? 0) > 1;
      const hidden = userId !== this.selfId && counts.has(userId) && !occupants.has(userId);
      if ((reason === "duplicate" && !duplicated) || (reason === "hidden" && !hidden)) this.flags.delete(userId);
    }
    return this.current();
  }

  /** Whether `userId` is flagged: its device key must not be remembered as theirs (known-keys.ts). */
  isFlagged(userId: string): boolean {
    return this.flags.has(userId);
  }

  /** When the next check must run for a leaving grace to run out (epoch ms), if any. */
  nextCheckAt(): number | null {
    let next: number | null = null;
    for (const since of this.leavingSince.values()) {
      const at = since + LEAVING_GRACE_MS;
      if (next === null || at < next) next = at;
    }
    return next;
  }

  current(): HolderFlag[] {
    return [...this.flags].map(([userId, reason]) => ({ userId, reason }));
  }

  private flag(userId: string, reason: HolderFlagReason) {
    // A duplicate is the more serious finding; it isn't downgraded.
    if (this.flags.get(userId) !== "duplicate") this.flags.set(userId, reason);
  }
}
