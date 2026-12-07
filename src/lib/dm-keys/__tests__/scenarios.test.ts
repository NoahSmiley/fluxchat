// The scenario simulator (simulator.ts) over seeded sequences: every invariant holds after every
// step and after the quiet period. SIM_RUNS, SIM_STEPS and SIM_SEED run more (the report's runs
// were thousands); a failure is shrunk to a minimal sequence, which becomes a test below.
import { describe, expect, it } from "vitest";
import { generate, outcome, shrink, type Step } from "./simulator.js";

const RUNS = Number(process.env.SIM_RUNS ?? 40);
const STEPS = Number(process.env.SIM_STEPS ?? 20);
const FIRST = Number(process.env.SIM_SEED ?? 1);

describe("scenario simulator", () => {
  it(`holds every invariant over ${RUNS} seeded sequences of ${STEPS} steps`, async () => {
    const failures: string[] = [];
    for (let seed = FIRST; seed < FIRST + RUNS && failures.length < 3; seed++) {
      const steps = generate(seed, STEPS);
      const violation = await outcome(steps);
      if (!violation) continue;
      const minimal: Step[] = await shrink(steps, violation.invariant);
      failures.push(`seed ${seed}: ${violation.message}\n  minimal: ${JSON.stringify(minimal)}`);
    }
    expect(failures).toEqual([]);
  }, RUNS * 30_000);
});

/** Minimal sequences the simulator found, each a bug fixed since: they hold every invariant now. */
describe("scenario simulator, reproductions", () => {
  const found: [string, Step[]][] = [
    [
      // A removed computer comes back by the recovery key; the server is restored to before that.
      // The Mac puts its version back under the number of the computer's own join, so the computer
      // took the Mac's version for its own, never walked it, and never wrote itself in again.
      "a version another computer put back under this computer's own number is walked, not taken for its own",
      [{ op: "remove", a: 536, b: 799 }, { op: "snapshot", a: 496, b: 179 }, { op: "unlock", a: 232, b: 686 }, { op: "restore", a: 793, b: 345 }],
    ],
    [
      // After a restore from before a new recovery key, a new computer joins the restored copy by an
      // older recovery key; the others' Put mine back left it out, which the server refuses.
      "Put mine back takes along a computer that joined the restored copy by writing itself in",
      [
        { op: "addByLink", a: 459, b: 877 }, { op: "snapshot", a: 137, b: 188 }, { op: "bobSetsUp", a: 401, b: 475 },
        { op: "newRecoveryKey", a: 958, b: 785 }, { op: "restore", a: 898, b: 495 }, { op: "addByKey", a: 863, b: 403 },
      ],
    ],
    [
      "computers added after a restore's snapshot, and one removed before, end with the same computers everywhere",
      [
        { op: "snapshot", a: 339, b: 103 }, { op: "remove", a: 40, b: 61 }, { op: "addByLink", a: 914, b: 365 },
        { op: "addByLink", a: 701, b: 18 }, { op: "addByKey", a: 923, b: 116 }, { op: "restore", a: 831, b: 967 },
      ],
    ],
    [
      // A restore from before a removal makes the removed laptop a member of the server's copy
      // again; it writes itself in there under a new id. The Mac's Put mine back (an approved
      // removal) took that new id in, as a computer that joined, and sealed it the new backup key.
      "Put mine back from before a removal doesn't take in a computer that joined the restored copy",
      [{ op: "addByLink", a: 738, b: 255 }, { op: "snapshot", a: 599, b: 110 }, { op: "remove", a: 302, b: 539 }, { op: "restore", a: 504, b: 228 }],
    ],
    [
      // The stolen laptop writes the key accepted for Bob as one of its own, dated back. The others
      // kept their own and didn't write it over (not news to them), so a computer linked next took
      // the planted key, and sealed to it what it sent Bob.
      "a contact entry a stolen computer planted, dated back, is written over before a new computer takes it",
      [{ op: "steal", a: 919, b: 137 }, { op: "bobSetsUp", a: 628, b: 843 }, { op: "hostileWrite", a: 827, b: 270 }, { op: "addByLink", a: 985, b: 800 }],
    ],
    [
      // The Laptop removes the Mac; the server is restored to before that, and the Mac (a member
      // there again) and a new PC write to it, past the Laptop's version number. The Laptop took the
      // server's newer versions for ones it couldn't check, not for a server gone back, so it never
      // offered to put the removal back; its writes were refused for good.
      "a server gone back and written past this computer's number is still taken for one gone back",
      [{ op: "snapshot", a: 121, b: 324 }, { op: "remove", a: 767, b: 12 }, { op: "restore", a: 814, b: 142 }, { op: "addByKey", a: 903, b: 567 }],
    ],
    [
      // On the server's restored copy, a new recovery key seals a new backup key for the Mac: its Put
      // mine back showed only the write keys of backup keys it held before, and was refused for good.
      "Put mine back shows the write key of a backup key sealed for it since",
      [
        { op: "snapshot", a: 116, b: 949 }, { op: "addByKey", a: 788, b: 931 }, { op: "restore", a: 853, b: 429 },
        { op: "addByLink", a: 787, b: 705 }, { op: "unlock", a: 722, b: 252 }, { op: "steal", a: 757, b: 465 },
        { op: "newRecoveryKey", a: 983, b: 703 },
      ],
    ],
    [
      // A server restored to before the removal of the laptop, which alone holds that copy's backup
      // key: the computers that joined since (a new recovery key) held none of its backup keys, so
      // Put mine back refused for want of a write key, though its approved removal needs none.
      "Put mine back with an approval doesn't need the write key of the server's copy",
      [
        { op: "remove", a: 569, b: 536 }, { op: "snapshot", a: 740, b: 183 }, { op: "newRecoveryKey", a: 92, b: 291 },
        { op: "addByKey", a: 915, b: 693 }, { op: "addByLink", a: 996, b: 431 }, { op: "addByKey", a: 256, b: 288 },
        { op: "remove", a: 311, b: 501 }, { op: "restore", a: 139, b: 180 },
      ],
    ],
    [
      // A computer, locked while the server lied about Bob's key (saying he set up), took the lie on
      // its first sighting of him; joining the account later, it kept that over the key the account
      // had accepted, and sealed to the server's key.
      "a computer joining takes the account's key for someone over what it saw of them before",
      [{ op: "snapshot", a: 491, b: 347 }, { op: "addByLink", a: 277, b: 442 }, { op: "restore", a: 154, b: 793 }, { op: "addByLink", a: 491, b: 793 }, { op: "lie", a: 162, b: 847 }],
    ],
    [
      // The Mac sealed a message to a key the server swapped in for Bob (taken quietly: he wasn't set
      // up). Another computer's newer entry for Bob, merged in, lacked that key in the keys that
      // opened his messages, and the Mac could no longer read its own message.
      "merging people's keys keeps the keys of theirs each computer opened messages with",
      [
        { op: "snapshot", a: 359, b: 856 }, { op: "lie", a: 965, b: 408 }, { op: "aliceSends", a: 722, b: 85 },
        { op: "restore", a: 677, b: 742 }, { op: "addByLink", a: 992, b: 855 }, { op: "bobSetsUp", a: 270, b: 633 },
      ],
    ],
    [
      // The Mac removes the laptop; the server is restored to before that, a PC joins the restored
      // copy (the laptop a member there again) and removes no one; the Mac, unable to check that
      // line, takes it by the newest recovery key. The copy seals the laptop the Mac removed: every
      // ordinary write of the Mac's was refused, and nothing said why.
      "a computer the server's copy has back after its removal is said so, and removed again",
      [
        { op: "snapshot", a: 788, b: 520 }, { op: "remove", a: 338, b: 237 }, { op: "restore", a: 987, b: 887 },
        { op: "addByLink", a: 771, b: 669 }, { op: "sleep", a: 416, b: 792 }, { op: "addByKey", a: 214, b: 529 },
        { op: "remove", a: 18, b: 953 },
      ],
    ],
  ];
  for (const [name, steps] of found) {
    it(name, async () => {
      expect((await outcome(steps))?.message ?? null).toBeNull();
    }, 60_000);
  }
});
