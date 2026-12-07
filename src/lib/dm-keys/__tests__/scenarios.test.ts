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
    [
      // From 60-step runs: another computer puts its version back after a restore, then removes the
      // Mac, under numbers below a third computer's, which ignored that news and sealed with the key
      // the Mac holds.
      "a computer whose server is off its line hears every change of the backup",
      [
        { op: "addByLink", a: 705, b: 118 }, { op: "addByKey", a: 147, b: 214 }, { op: "snapshot", a: 36, b: 920 },
        { op: "addByLink", a: 350, b: 686 }, { op: "newRecoveryKey", a: 0, b: 577 }, { op: "restore", a: 178, b: 844 },
        { op: "putBack", a: 323, b: 0 }, { op: "remove", a: 8, b: 600 }, { op: "aliceSends", a: 33, b: 872 },
      ],
    ],
    [
      // The laptop's removal lost by a restore, the server written to past its number: the laptop
      // was stuck; and once put back, a computer lost a key of Bob's it had read with.
      "a server naming a replaced key has gone back, and keys of theirs that opened messages are kept",
      [
        { op: "restart", a: 550, b: 286 }, { op: "snapshot", a: 871, b: 705 }, { op: "remove", a: 485, b: 166 },
        { op: "restore", a: 66, b: 598 }, { op: "addByKey", a: 222, b: 407 }, { op: "lie", a: 815, b: 235 },
        { op: "sleep", a: 563, b: 736 }, { op: "addByLink", a: 897, b: 939 }, { op: "newRecoveryKey", a: 195, b: 601 },
        { op: "sleep", a: 549, b: 683 }, { op: "unlock", a: 933, b: 908 }, { op: "addByLink", a: 350, b: 310 },
        { op: "aliceSends", a: 606, b: 174 }, { op: "bobSetsUp", a: 142, b: 727 }, { op: "wake", a: 225, b: 485 },
        { op: "forge", a: 697, b: 315 },
      ],
    ],
    [
      "a computer brought in again after restores keeps reading what it sent",
      [
        { op: "snapshot", a: 427, b: 489 }, { op: "addByKey", a: 490, b: 707 }, { op: "sleep", a: 651, b: 273 },
        { op: "sleep", a: 168, b: 99 }, { op: "snapshot", a: 446, b: 489 }, { op: "addByLink", a: 352, b: 905 },
        { op: "sleep", a: 976, b: 971 }, { op: "snapshot", a: 461, b: 331 }, { op: "restore", a: 951, b: 127 },
        { op: "addByKey", a: 21, b: 664 }, { op: "lie", a: 231, b: 46 }, { op: "wake", a: 775, b: 654 },
        { op: "aliceSends", a: 163, b: 939 }, { op: "bobSetsUp", a: 60, b: 235 }, { op: "bobSends", a: 563, b: 649 },
      ],
    ],
    [
      // The Mac removes the laptop; a restore loses it; a PC joins the restored copy and removes the
      // Mac, sealing the new key for the laptop; the Mac comes back on that version, which it can't
      // write to, and the server goes back again. The Mac put that key back, which the laptop holds.
      "a key a computer this one removed holds is never put back: removing it again does that",
      [
        { op: "snapshot", a: 294, b: 140 }, { op: "bobSetsUp", a: 932, b: 304 }, { op: "remove", a: 942, b: 150 },
        { op: "restore", a: 550, b: 327 }, { op: "addByKey", a: 638, b: 988 }, { op: "remove", a: 807, b: 507 },
        { op: "putBack", a: 6, b: 843 }, { op: "unlock", a: 497, b: 213 }, { op: "restore", a: 467, b: 158 },
      ],
    ],
    [
      // A computer that first meets Bob through the server's lie starts the account over; when the
      // server is honest again, Bob's own key looked older, and the codes matching did nothing.
      "a computer that took a swapped key at first sight takes Bob's own once the codes match",
      [
        { op: "snapshot", a: 100, b: 616 }, { op: "newRecoveryKey", a: 861, b: 795 }, { op: "restore", a: 569, b: 549 },
        { op: "addByKey", a: 474, b: 40 }, { op: "addByLink", a: 96, b: 471 }, { op: "lie", a: 132, b: 762 },
        { op: "startOver", a: 566, b: 423 }, { op: "addByLink", a: 691, b: 552 }, { op: "aliceSends", a: 78, b: 768 },
      ],
    ],
    [
      // Bob sets up again on a new computer after a restore lost his first setup: his first
      // computer takes the new key with his recovery key, as his app asks.
      "Bob's first computer takes his new setup with the recovery key",
      [
        { op: "snapshot", a: 389, b: 634 }, { op: "bobSetsUp", a: 145, b: 364 }, { op: "restore", a: 739, b: 101 },
        { op: "bobAdds", a: 190, b: 291 }, { op: "bobSetsUp", a: 311, b: 832 },
      ],
    ],
    [
      // Bob's laptop, before his account set up again after a restore, writes to Alice under the key
      // the server named then; joining, it took the account's entry for her and lost that key.
      "a computer joining keeps the keys of theirs it read and sent with",
      [
        { op: "remove", a: 674, b: 983 }, { op: "snapshot", a: 472, b: 617 }, { op: "bobSetsUp", a: 321, b: 618 },
        { op: "addByLink", a: 500, b: 186 }, { op: "remove", a: 595, b: 206 }, { op: "restore", a: 552, b: 634 },
        { op: "bobAdds", a: 476, b: 119 }, { op: "bobSends", a: 643, b: 266 },
      ],
    ],
    [
      // Asleep, the Mac's session was one a restore didn't have: it fetched nothing, and was taken for
      // a computer that lost its keys. It is checked once it wakes and signs in again.
      "a computer asleep through a restore is checked once it wakes",
      [
        { op: "aliceSends", a: 13, b: 511 }, { op: "bobSends", a: 829, b: 54 }, { op: "newRecoveryKey", a: 802, b: 901 },
        { op: "wake", a: 288, b: 478 }, { op: "hostileWrite", a: 838, b: 719 }, { op: "thiefLinks", a: 529, b: 194 },
        { op: "remove", a: 664, b: 30 }, { op: "aliceSends", a: 834, b: 307 }, { op: "bobSetsUp", a: 373, b: 518 },
        { op: "hostileWrite", a: 90, b: 917 }, { op: "restart", a: 900, b: 121 }, { op: "aliceSends", a: 491, b: 23 },
        { op: "unlock", a: 704, b: 536 }, { op: "aliceSends", a: 630, b: 773 }, { op: "snapshot", a: 754, b: 653 },
        { op: "bobSends", a: 927, b: 73 }, { op: "bobAdds", a: 122, b: 854 }, { op: "sleep", a: 101, b: 642 },
        { op: "startOver", a: 413, b: 573 }, { op: "remove", a: 231, b: 470 }, { op: "putBack", a: 909, b: 404 },
        { op: "bobSends", a: 218, b: 883 }, { op: "aliceSends", a: 918, b: 145 }, { op: "sleep", a: 929, b: 231 },
        { op: "restart", a: 616, b: 281 }, { op: "loseNextAnswer", a: 412, b: 827 }, { op: "sleep", a: 16, b: 408 },
        { op: "restore", a: 326, b: 990 },
      ],
    ],
    [
      // A PC joins, a restore loses that, and the stolen laptop writes past the PC's version number:
      // the Mac, still counting the PC in, sealed for it in every write, which the server refused,
      // the laptop's removal too.
      "a write seals only for computers the server's copy seals, so the stolen one can be removed",
      [
        { op: "steal", a: 451, b: 56 }, { op: "addByLink", a: 619, b: 357 }, { op: "snapshot", a: 847, b: 853 },
        { op: "addByKey", a: 835, b: 385 }, { op: "restore", a: 510, b: 130 }, { op: "hostileWrite", a: 705, b: 104 },
      ],
    ],
  ];
  for (const [name, steps] of found) {
    it(name, async () => {
      expect((await outcome(steps))?.message ?? null).toBeNull();
    }, 60_000);
  }
});
