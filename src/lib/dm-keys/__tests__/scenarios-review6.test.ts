// Review 6's extended runs of the scenario simulator (simulator.ts, `extended`): reinstalls, two of
// the person's operations at once, Bob removing a computer, either person accepting a key change,
// a server forging with the key it swapped in, a thief planting a contact key dated ahead; and
// the invariants that a send the app takes is one the real server stores, that no tamper alert
// comes without a hostile version, that nothing is sealed to a planted key, that a thief's linked
// computer is announced. The fake server keeps the versions the real one keeps, and a restore
// loses the DMs stored since its backup. Each reproduction is one class found: review 6's first,
// then the ones its runs at scale found ("Found at scale"); they failed until the commit each
// names fixed them. SIM_RUNS, SIM_STEPS and SIM_SEED run more.
import { describe, expect, it } from "vitest";
import { EXTENDED_WEIGHTS, generate, outcome, trace, type Step } from "./simulator.js";

const RUNS = Number(process.env.SIM_RUNS ?? 40);
const STEPS = Number(process.env.SIM_STEPS ?? 25);
const FIRST = Number(process.env.SIM_SEED ?? 1);

describe("scenario simulator, review 6's extended runs", () => {
  it(`holds every invariant over ${RUNS} extended sequences of ${STEPS} steps`, async () => {
    const failures: string[] = [];
    for (let seed = FIRST; seed < FIRST + RUNS && failures.length < 5; seed++) {
      const violation = await outcome(generate(seed, STEPS, EXTENDED_WEIGHTS), { extended: true });
      if (violation) failures.push(`seed ${seed}: ${violation.message}`);
    }
    expect(failures).toEqual([]);
  }, RUNS * 30_000);
});

describe("scenario simulator, review 6's reproductions", () => {
  const found: [string, Step[]][] = [
    [
      // The laptop is reinstalled (it joins again under a new id); the server is restored from a
      // backup taken before; the Mac puts its version back, which can't seal the laptop's new id
      // (the server's rule) and so leaves it out: the laptop, walking it, says its backup was
      // tampered with (R6-1).
      "a restore that lost a computer's joining, then the other's Put mine back: no tamper alert",
      [{ op: "reinstall", a: 586, b: 922 }, { op: "snapshot", a: 279, b: 771 }, { op: "reinstall", a: 833, b: 847 }, { op: "restore", a: 510, b: 457 }],
    ],
    [
      // The same restore: until something puts it back in, the linked computer is ready and sends
      // with no error, and the real server drops every message (R6-2).
      "a computer whose joining a restore lost doesn't send into a server that drops it",
      [{ op: "snapshot", a: 978, b: 861 }, { op: "addByLink", a: 731, b: 278 }, { op: "restore", a: 726, b: 451 }, { op: "aliceSends", a: 869, b: 640 }],
    ],
    [
      // The Mac removes the laptop; the laptop, signed out and locked, starts over (as the app
      // offers). Its ring doesn't carry its own removal; the Mac, entering the new recovery key,
      // says its backup was tampered with (R6-1b).
      "a removed computer that starts over: entering the new recovery key raises no tamper alert",
      [{ op: "remove", a: 283, b: 927 }, { op: "snapshot", a: 948, b: 175 }, { op: "restore", a: 53, b: 43 }, { op: "startOver", a: 784, b: 803 }],
    ],
    [
      // The stolen laptop writes Bob's entry with a key of the thief's, dated ahead; a computer
      // of Alice's reinstalled after that takes it at first look and seals to it (R6-11).
      "a computer reinstalled after the stolen laptop planted a key as Bob's doesn't seal to it",
      [
        { op: "addByKey", a: 293, b: 639 }, { op: "remove", a: 70, b: 845 }, { op: "addByLink", a: 507, b: 60 }, { op: "steal", a: 855, b: 947 },
        { op: "forge", a: 704, b: 655 }, { op: "failNextWrite", a: 161, b: 808 }, { op: "hostileWrite", a: 951, b: 487 },
        { op: "reinstall", a: 771, b: 414 }, { op: "sleep", a: 756, b: 535 }, { op: "aliceSends", a: 542, b: 253 },
      ],
    ],
    [
      // The Mac removes the laptop; a restore loses the removal; the Mac goes on sending with its
      // newer key (the server's is one the laptop holds) and is reinstalled before Put mine back:
      // that key was on the Mac alone, and what it sent since the restore no longer opens there.
      "a computer reinstalled before Put mine back still reads what it sent since the restore",
      [{ op: "snapshot", a: 784, b: 527 }, { op: "remove", a: 20, b: 703 }, { op: "restore", a: 632, b: 674 }, { op: "aliceSends", a: 64, b: 241 }, { op: "reinstall", a: 830, b: 948 }],
    ],
    [
      // Found at scale (extended seed 50, 30 steps). The laptop removes the Mac; a restore loses
      // the removal and PC-4's joining; the laptop puts its version back, listing PC-4 but unable
      // to seal it (the server's rule). A computer linked from the laptop then writes a version
      // without PC-4 (it can't take in a computer nobody sealed): the laptop says its backup was
      // tampered with, and so does the linked computer, for the PC listed and unsealed.
      "a version that leaves out a computer the one before only listed, unsealed: no tamper alert",
      [
        { op: "snapshot", a: 109, b: 336 }, { op: "addByKey", a: 239, b: 129 }, { op: "sleep", a: 971, b: 898 }, { op: "remove", a: 999, b: 724 },
        { op: "restore", a: 98, b: 328 }, { op: "putBack", a: 928, b: 193 }, { op: "addByLink", a: 529, b: 253 },
      ],
    ],
    [
      // Found at scale (extended seed 100008, 60 steps). PC-5 accepts Bob's new key (Bob removed a
      // computer), PC-7 joins and takes it, reads what Bob sends with it; a restore takes Bob's
      // new key out of the server's list; PC-7 removes PC-5: PC-5's entry for Bob is dropped,
      // as the server no longer names that key, and PC-7 no longer reads Bob's messages.
      "removing the computer that accepted a contact's key, after a restore: its messages still open",
      [
        { op: "bobSetsUp", a: 750, b: 338 }, { op: "bobAdds", a: 265, b: 578 }, { op: "snapshot", a: 124, b: 719 }, { op: "addByKey", a: 911, b: 962 },
        { op: "remove", a: 39, b: 364 }, { op: "bobRemoves", a: 925, b: 404 }, { op: "race", a: 633, b: 624 }, { op: "race", a: 392, b: 630 },
        { op: "bobSends", a: 536, b: 251 }, { op: "addByKey", a: 951, b: 601 }, { op: "addByKey", a: 846, b: 214 }, { op: "unlock", a: 852, b: 449 },
        { op: "restore", a: 399, b: 216 }, { op: "bobSends", a: 96, b: 226 }, { op: "remove", a: 199, b: 618 }, { op: "aliceSends", a: 14, b: 423 },
      ],
    ],
    [
      // Found at scale (extended seed 100012, 60 steps). The Mac is reinstalled (it joins again);
      // a restore loses that; PC-4 joins on the restored server; the Mac puts its version back,
      // under the laptop's version number. The laptop walks from the version before (it isn't
      // its own either), never opening PC-4's: PC-4, sealed but not seen writing itself in, is
      // taken for planted.
      "a computer that joined after a restore, then a Put mine back under another's number: no tamper alert",
      [{ op: "snapshot", a: 885, b: 114 }, { op: "reinstall", a: 246, b: 285 }, { op: "restore", a: 740, b: 974 }, { op: "addByKey", a: 840, b: 603 }],
    ],
    [
      // Found at scale (extended seed 63, 30 steps). The laptop is reinstalled (it joins again);
      // a restore loses that; PC-4 joins on the restored server and writes a version under the
      // Mac's number, without the laptop's new id (it never knew it). The Mac took it for another
      // computer's Put mine back and walked it as a newer version: one that left out a computer
      // its own sealed, so "tampered with", where the server had gone behind it.
      "a version under this computer's number that lacks a computer its own lists: the server is behind, not tampered with",
      [{ op: "snapshot", a: 207, b: 91 }, { op: "reinstall", a: 787, b: 868 }, { op: "restore", a: 6, b: 495 }, { op: "addByKey", a: 464, b: 257 }, { op: "aliceSends", a: 717, b: 281 }],
    ],
    [
      // Found at scale (extended seed 100124, 60 steps): a simulator fix. The removed laptop starts
      // over; the Mac, before it even sees that, is reinstalled and enters the new recovery key:
      // the account key it sent with is then only on PC-6, which hasn't entered the new recovery
      // key yet. Until it does (the quiet period has it), the Mac can't read what it sent: not
      // lost, on its way back. The final check still holds the Mac to reading it.
      "a key only on a computer yet to enter the new recovery key, after a start over: on its way back, not lost",
      [
        { op: "addByLink", a: 40, b: 527 }, { op: "remove", a: 419, b: 171 }, { op: "steal", a: 965, b: 579 }, { op: "thiefLinks", a: 978, b: 971 },
        { op: "addByKey", a: 927, b: 423 }, { op: "sleep", a: 205, b: 131 }, { op: "wake", a: 46, b: 97 }, { op: "aliceSends", a: 913, b: 327 },
        { op: "startOver", a: 791, b: 351 }, { op: "reinstall", a: 549, b: 978 }, { op: "aliceSends", a: 523, b: 763 }, { op: "wake", a: 577, b: 166 },
      ],
    ],
    [
      // Found at scale (extended seed 100143, 60 steps): a simulator fix. The server swaps in a key
      // for Bob; on the Mac the person accepts it while a message is being sent there (a race):
      // the message goes to the key she accepted, which the invariant took for the swap's victory.
      "a message sent on the computer where the person is just accepting the server's key for Bob",
      [
        { op: "remove", a: 103, b: 302 }, { op: "forge", a: 404, b: 203 }, { op: "lie", a: 791, b: 716 }, { op: "addByKey", a: 655, b: 437 },
        { op: "steal", a: 809, b: 777 }, { op: "addByKey", a: 499, b: 839 }, { op: "remove", a: 283, b: 650 }, { op: "remove", a: 840, b: 270 },
        { op: "addByKey", a: 760, b: 510 }, { op: "remove", a: 686, b: 47 }, { op: "unlock", a: 186, b: 843 }, { op: "unlock", a: 55, b: 73 },
        { op: "sleep", a: 905, b: 870 }, { op: "race", a: 741, b: 948 },
      ],
    ],
    [
      // Found at scale (extended seed 307, 30 steps). The Mac removes the laptop; a restore loses
      // the removal; the person enters an older recovery key on the laptop, which opens the
      // restored copy: one that seals the laptop's old id again, which it knows was removed. The
      // laptop rightly refuses (removed it again first), and also said its backup was tampered with.
      "a restore that lost a removal, then the older recovery key on the removed computer: no tamper alert",
      [{ op: "snapshot", a: 856, b: 721 }, { op: "remove", a: 742, b: 667 }, { op: "restore", a: 58, b: 128 }, { op: "unlock", a: 756, b: 458 }],
    ],
    [
      // Found at scale (extended seed 360, 30 steps). The Mac removes the laptop; PC-4 joins and
      // removes the Mac; the laptop, removed and locked, starts over: its ring doesn't carry the
      // Mac's removal, which it never saw. PC-4 enters the new recovery key and writes the Mac's
      // removal back in an ordinary version: the laptop took that for a stolen computer's removal.
      "a start over that didn't know of a removal, then a computer that did joins: no tamper alert",
      [
        { op: "remove", a: 786, b: 913 }, { op: "addByKey", a: 140, b: 111 }, { op: "remove", a: 203, b: 398 }, { op: "snapshot", a: 15, b: 627 },
        { op: "restore", a: 489, b: 696 }, { op: "startOver", a: 237, b: 885 },
      ],
    ],
    [
      // The same seed, at full length: the only other computer holding the key is asleep. Reading
      // there would fetch; the key is told from its ring.
      "a key only on an asleep computer yet to enter the new recovery key: on its way back, not lost",
      [
        { op: "addByLink", a: 40, b: 527 }, { op: "remove", a: 419, b: 171 }, { op: "steal", a: 965, b: 579 }, { op: "forgeSwap", a: 46, b: 548 },
        { op: "restore", a: 413, b: 845 }, { op: "thiefLinks", a: 978, b: 971 }, { op: "forge", a: 339, b: 899 }, { op: "restore", a: 872, b: 340 },
        { op: "addByKey", a: 927, b: 423 }, { op: "sleep", a: 205, b: 131 }, { op: "aliceSends", a: 811, b: 782 }, { op: "bobAccepts", a: 745, b: 635 },
        { op: "race", a: 842, b: 399 }, { op: "startOver", a: 581, b: 654 }, { op: "wake", a: 46, b: 97 }, { op: "steal", a: 637, b: 845 },
        { op: "aliceSends", a: 913, b: 327 }, { op: "restart", a: 442, b: 898 }, { op: "loseNextAnswer", a: 83, b: 689 }, { op: "addByLink", a: 266, b: 911 },
        { op: "loseNextAnswer", a: 600, b: 874 }, { op: "bobSends", a: 229, b: 939 }, { op: "bobRemoves", a: 73, b: 266 }, { op: "addByLink", a: 869, b: 32 },
        { op: "aliceSends", a: 687, b: 920 }, { op: "forge", a: 705, b: 798 }, { op: "sleep", a: 664, b: 768 }, { op: "thiefLinks", a: 11, b: 920 },
        { op: "startOver", a: 791, b: 351 }, { op: "reinstall", a: 549, b: 978 }, { op: "lie", a: 537, b: 987 }, { op: "aliceSends", a: 523, b: 763 },
      ],
    ],
    [
      // Found at scale (extended seed 100124, 60 steps). The Mac removes the stolen linked
      // computer; the laptop, removed before that, starts over, its ring without that removal;
      // PC-6, which knew of it, enters the new recovery key: it took the start over's version,
      // missing a removal it knew, for a stolen computer's dropping it.
      "a start over that didn't know of a removal: the computer that did enters the new recovery key, no tamper alert",
      [
        { op: "addByLink", a: 40, b: 527 }, { op: "remove", a: 419, b: 171 }, { op: "steal", a: 965, b: 579 }, { op: "thiefLinks", a: 978, b: 971 },
        { op: "addByKey", a: 927, b: 423 }, { op: "sleep", a: 205, b: 131 }, { op: "race", a: 842, b: 399 }, { op: "wake", a: 46, b: 97 },
        { op: "startOver", a: 791, b: 351 }, { op: "reinstall", a: 549, b: 978 }, { op: "wake", a: 329, b: 121 }, { op: "snapshot", a: 670, b: 562 },
        { op: "unlock", a: 304, b: 247 },
      ],
    ],
    [
      // Found at scale (extended seed 100124, 60 steps). The removed laptop starts over; the Mac
      // enters the new recovery key and removes the stolen linked computer; the server, holding
      // that computer's keys, makes a message "from Bob" sealed with the key the start over
      // replaced. The laptop dated that replacement by its own clock, ahead of the server's which
      // dates messages, and showed the server's message as Bob's.
      "a start over dates the key it replaced by the server's clock: a message the server makes with it isn't Bob's",
      [
        { op: "addByLink", a: 40, b: 527 }, { op: "remove", a: 419, b: 171 }, { op: "steal", a: 965, b: 579 }, { op: "thiefLinks", a: 978, b: 971 },
        { op: "addByKey", a: 927, b: 423 }, { op: "sleep", a: 205, b: 131 }, { op: "wake", a: 46, b: 97 }, { op: "startOver", a: 791, b: 351 },
        { op: "unlock", a: 304, b: 247 }, { op: "remove", a: 932, b: 856 }, { op: "forge", a: 243, b: 642 },
      ],
    ],
    [
      // Found at scale (extended seed 100332, 60 steps). The laptop, removed, starts over and
      // removes PC-4; the Mac, asleep through that, removes PC-5 on its own line, its version
      // listing PC-4 unsealed (the server won't seal a removed computer). The laptop then enters
      // the Mac's recovery key and writes PC-4's removal back in an ordinary version: the Mac
      // took that for a stolen computer dropping a computer its version listed.
      "a removal brought back of a computer the version before only listed, unsealed: no tamper alert",
      [
        { op: "sleep", a: 274, b: 86 }, { op: "remove", a: 763, b: 856 }, { op: "wake", a: 226, b: 353 }, { op: "addByKey", a: 830, b: 995 },
        { op: "startOver", a: 587, b: 737 }, { op: "sleep", a: 247, b: 165 }, { op: "remove", a: 291, b: 213 }, { op: "addByKey", a: 429, b: 613 },
        { op: "remove", a: 588, b: 793 },
      ],
    ],
    [
      // Found at scale (extended seed 307 at full length, 30 steps). The laptop is reinstalled (it
      // joins again under a new id); the Mac removes that new id; a restore goes back to before
      // the laptop even joined again; the laptop, locked, enters the older recovery key: the
      // version it opens doesn't carry a removal it knows (it predates that computer), which it
      // took for one dropped.
      "the older recovery key opens a version from before the removed computer joined: no tamper alert",
      [{ op: "snapshot", a: 856, b: 721 }, { op: "reinstall", a: 853, b: 840 }, { op: "remove", a: 742, b: 667 }, { op: "restore", a: 58, b: 128 }, { op: "unlock", a: 756, b: 458 }],
    ],
    [
      // Found at scale (extended seed 993, 30 steps). The Mac sleeps; the laptop takes a new
      // recovery key, is reinstalled, and removes the Mac. The Mac wakes: told it was removed as
      // it starts, it comes back under a new id while its walk runs, and the versions sealed for
      // its old id only read as its being left out, "tampered with".
      "a removed computer that comes back under a new id while it walks: no tamper alert",
      [{ op: "sleep", a: 717, b: 488 }, { op: "race", a: 775, b: 856 }, { op: "reinstall", a: 156, b: 783 }, { op: "remove", a: 689, b: 255 }, { op: "wake", a: 771, b: 543 }, { op: "unlock", a: 542, b: 767 }],
    ],
    [
      // Found at scale (extended seed 100384, 60 steps): a simulator fix, with the app's warning
      // (16967e31). The laptop removes the Mac and sends with its new key; the Mac starts over; the
      // laptop is reinstalled before it enters the new recovery key, so what it sent is lost: the
      // key was only there. The app, open on the laptop before the person reinstalls it, now says
      // to enter the new recovery key first, and the simulated person does.
      "a computer the account moved on from without it isn't reinstalled before it enters the new recovery key",
      [{ op: "sleep", a: 948, b: 270 }, { op: "remove", a: 837, b: 118 }, { op: "wake", a: 616, b: 277 }, { op: "aliceSends", a: 465, b: 290 }, { op: "startOver", a: 766, b: 392 }, { op: "reinstall", a: 329, b: 360 }],
    ],
    [
      // Found at scale (extended seed 1461, 30 steps). The Mac removes the laptop (a new account
      // key); the stolen linked computer writes a version with only the newest key; the Mac keeps
      // the old one but, comparing with its own ring, found nothing to write back; reinstalled, it
      // takes the server's ring and no longer reads what it sent before the removal.
      "a version that drops an old account key is written over, so a reinstall still reads what that key opens",
      [{ op: "remove", a: 814, b: 877 }, { op: "addByLink", a: 142, b: 84 }, { op: "steal", a: 201, b: 259 }, { op: "hostileWrite", a: 640, b: 154 }, { op: "reinstall", a: 996, b: 218 }],
    ],
    [
      // Found at scale (extended seed 1427, 30 steps). Linked-5 joins after the server's backup and
      // sleeps; a restore loses its joining; Linked-4 puts its version back (listing Linked-5,
      // unsealed) under Linked-5's version number; PC-6 joins and writes a version without it.
      // Linked-5 wakes and walks that version from its own: it judged whether it had been only
      // listed by the version it trusts, which isn't the server's under that number, and so took
      // its being left out for tampering.
      "a computer whose joining a restore lost, left out by a computer joining after: no tamper alert",
      [
        { op: "addByLink", a: 990, b: 838 }, { op: "snapshot", a: 6, b: 33 }, { op: "addByLink", a: 134, b: 959 }, { op: "sleep", a: 219, b: 331 },
        { op: "restore", a: 503, b: 101 }, { op: "putBack", a: 479, b: 22 }, { op: "addByKey", a: 348, b: 848 },
      ],
    ],
    [
      // Found at scale (extended seed 200132, 45 steps). The Mac removes the linked computer (a new
      // account key); the server swaps in a key for Bob, who isn't set up; Linked-5 joins; the
      // server, holding the removed computer's keys, makes a message "from Bob" (v2, set up)
      // sealed with the replaced key. Linked-5, which never saw that key replaced, showed it and
      // took Bob as set up from it; accepting the swapped key there then had the laptop seal to it.
      "a computer joining after a removal doesn't take a message sealed with the replaced key as Bob's",
      [
        { op: "addByLink", a: 71, b: 514 }, { op: "race", a: 315, b: 117 }, { op: "lie", a: 795, b: 100 }, { op: "addByLink", a: 912, b: 651 },
        { op: "forge", a: 794, b: 465 }, { op: "aliceAccepts", a: 85, b: 752 }, { op: "aliceSends", a: 526, b: 895 },
      ],
    ],
    [
      // Found at scale under the password (extended seed 200387, 45 steps). Her password is reset by
      // email while the Mac, the only computer with her keys, sleeps; the Mac wakes and sends, and
      // is reinstalled before her new password was entered anywhere, which nothing asked of it:
      // what only it had was gone, then excused as the risk she accepted of a reset. Now the Mac
      // learns of the reset from the vault's epoch and asks for the new password before she can
      // reinstall it, which moves its keys to the new vault: nothing is lost, and nothing excused.
      "a reinstall after a reset by email the computer slept through: it asks for the new password first, and nothing is lost",
      [
        { op: "remove", a: 38, b: 515 }, { op: "sleep", a: 666, b: 647 }, { op: "newRecoveryKey", a: 824, b: 113 }, { op: "wake", a: 46, b: 842 },
        { op: "aliceSends", a: 432, b: 928 }, { op: "reinstall", a: 352, b: 877 }, { op: "race", a: 189, b: 630 }, { op: "bobRemoves", a: 75, b: 393 },
      ],
    ],
    [
      // Found at scale once computers asked for the new password (extended seed 100255, 60 steps).
      // A reset nobody has answered yet; a new computer can open nothing; the thief, holding the
      // laptop, writes a version that raises the Mac's tampering alert; she starts over on the new
      // computer; then, on the Mac, which asks, she enters the new password. The start over is
      // sealed with the new vault already, so the Mac took that as done, though it never took the
      // start over in (the tampering alert kept it from showing as a version it couldn't trust):
      // its keys weren't in the account, and reinstalled, it lost them. Now the password takes in a
      // newer version the vault opens, as unlocking does, carrying the Mac's keys into it.
      "after a start over elsewhere that a tampering alert hid, the new password brings the keys into it",
      [
        { op: "race", a: 928, b: 289 }, { op: "steal", a: 647, b: 72 }, { op: "hostileWrite", a: 78, b: 563 }, { op: "startOver", a: 95, b: 863 },
        { op: "reinstall", a: 638, b: 515 },
      ],
    ],
    [
      // Found at scale (extended seed 100264, 60 steps). The Mac removes the laptop with the new
      // vault before anyone answered the reset; a restore loses that; the laptop, back, can't open
      // the restored version with the new vault (no computer moved the keys to it yet), and is
      // reinstalled while locked. Nothing is lost: the Mac holds the key, and the laptop reads
      // again once it unlocks. The reinstall's excuse used to call it lost; now a locked computer's
      // reading is on its way back while another of hers holds the key.
      "a computer reinstalled while locked after a reset reads again once unlocked: nothing is excused as lost",
      [
        { op: "addByKey", a: 702, b: 261 }, { op: "addByLink", a: 407, b: 387 }, { op: "snapshot", a: 659, b: 233 }, { op: "newRecoveryKey", a: 315, b: 429 },
        { op: "race", a: 223, b: 639 }, { op: "restore", a: 584, b: 611 }, { op: "unlock", a: 904, b: 184 }, { op: "reinstall", a: 391, b: 368 },
        { op: "remove", a: 828, b: 755 }, { op: "snapshot", a: 937, b: 51 }, { op: "failNextWrite", a: 837, b: 42 }, { op: "aliceAccepts", a: 532, b: 523 },
      ],
    ],
    [
      // Found at scale (extended seed 785, 30 steps). After a reset nobody answered yet, a computer
      // added then can open nothing; the thief links a computer of its own, which the Mac announces;
      // the Mac, asked, takes the new password and is reinstalled (its notes go). The added computer
      // unlocks only later, so it never saw the thief's computer join: it isn't one that should have
      // said so (the run counted it by when it was made, not when it came in).
      "a computer that came into the account after the thief's joined isn't held to announcing it",
      [
        { op: "newRecoveryKey", a: 564, b: 167 }, { op: "steal", a: 754, b: 255 }, { op: "addByLink", a: 370, b: 329 }, { op: "thiefLinks", a: 284, b: 9 },
        { op: "reinstall", a: 750, b: 123 },
      ],
    ],
    [
      // Review 8 (R8-1), as a run: the Mac removes the laptop (a new vault key), then the server
      // hands the Mac the vault from before and she enters her password there. Flow D rotates; the
      // old vault key never seals anything again (old-vault-sealed), and after the quiet period no
      // replaced vault key opens the latest version (stale-vault).
      "an old vault handed back after a removal: the app rotates and never seals with it",
      [{ op: "remove", a: 0, b: 1 }, { op: "oldVault", a: 0, b: 0 }, { op: "aliceSends", a: 0, b: 0 }, { op: "bobSends", a: 0, b: 0 }],
    ],
    [
      // Found at scale under review 8 (extended seed 100091, 60 steps): a password reset (rotated at
      // once), a thief, its removal, then a second reset racing a send. The send went to the key
      // the account had as it began, which the second reset's loot holds; the rotation landed while
      // it was on its way. Not an old password reading anything after the rotation: the run now
      // judges a message by the account's key when its send began.
      "a send racing a rotation went to the key before it: not one sent after",
      [
        { op: "newRecoveryKey", a: 340, b: 294 }, { op: "steal", a: 377, b: 662 }, { op: "hostileWrite", a: 314, b: 914 }, { op: "remove", a: 319, b: 804 },
        { op: "race", a: 688, b: 936 },
      ],
    ],
    [
      // Found at scale under review 8 (extended seed 100138, 60 steps), excused then, fixed under
      // review 9. Alice's key moves on twice (a reset's rotation, which Bob is shown and doesn't
      // take; then her removal of the Mac, which he takes); the server is restored to between the
      // two. Bob was offered the key in between again, which the removed Mac holds, and once he took
      // it, sealed to it. His computer saw her move on from it: it is never offered again.
      "a key Bob was shown and passed by, named again by a server gone back, isn't offered: the removed Mac reads nothing",
      [
        { op: "newRecoveryKey", a: 319, b: 810 }, { op: "startOver", a: 587, b: 461 }, { op: "snapshot", a: 801, b: 613 }, { op: "aliceSends", a: 999, b: 381 },
        { op: "wake", a: 832, b: 788 }, { op: "hostileWrite", a: 954, b: 685 }, { op: "remove", a: 754, b: 218 }, { op: "aliceSends", a: 913, b: 243 },
        { op: "bobAccepts", a: 429, b: 652 }, { op: "restart", a: 954, b: 695 }, { op: "putBack", a: 65, b: 585 }, { op: "aliceSends", a: 362, b: 333 },
        { op: "snapshot", a: 72, b: 566 }, { op: "addByKey", a: 57, b: 914 }, { op: "restore", a: 832, b: 92 }, { op: "wake", a: 904, b: 381 },
        { op: "bobAccepts", a: 548, b: 710 }, { op: "putBack", a: 26, b: 314 }, { op: "bobSends", a: 66, b: 901 },
      ],
    ],
    [
      // Found at scale (extended seed 100268, 60 steps). Two computers join; a restore loses their
      // joining; the Mac removes one on the restored copy (a new vault key) and a reset replaces
      // that. The PC, its own line gone (its "couldn't check" alert up), was handed the removal's
      // vault key, which opens the restored latest: it joined it and wrote, sealing its keys with a
      // vault the account had moved on from. Now it joins a line it can't vouch for only by a
      // rotation, sealing with a new vault key (UnlockResult "stale", rejoin).
      "a vault key handed to a computer off its own line seals nothing: it joins by a rotation",
      [
        { op: "snapshot", a: 115, b: 802 }, { op: "addByKey", a: 883, b: 304 }, { op: "addByLink", a: 757, b: 625 }, { op: "restore", a: 182, b: 207 },
        { op: "remove", a: 136, b: 506 }, { op: "newRecoveryKey", a: 830, b: 757 }, { op: "oldVault", a: 530, b: 967 },
      ],
    ],
    [
      // Found at scale (extended seed 100397, 60 steps). PC-5 puts its version back as version 4 on
      // a restored server; a second restore takes the server back to an older copy, and the prune
      // drops that copy's own version 4. Walking from its version 4, PC-5 judged the copy's version
      // 5, written long before, as the one that removed it, and dated its account key's replacement
      // before that key was made: the Mac's message sealed with it since showed as "replaced before
      // it was sent". A version dated before the one a computer trusts no longer follows it.
      "a version dated before the one a computer trusts doesn't replace its key: what was sealed with it since still reads",
      [
        { op: "snapshot", a: 680, b: 501 }, { op: "addByKey", a: 448, b: 808 }, { op: "race", a: 543, b: 577 }, { op: "race", a: 913, b: 929 },
        { op: "remove", a: 618, b: 489 }, { op: "snapshot", a: 196, b: 524 }, { op: "oldVault", a: 487, b: 438 }, { op: "restore", a: 466, b: 816 },
        { op: "putBack", a: 750, b: 784 }, { op: "newRecoveryKey", a: 850, b: 157 }, { op: "restore", a: 827, b: 78 }, { op: "aliceSends", a: 396, b: 944 },
      ],
    ],
    [
      // Found at scale (extended seed 100021, 60 steps) with the rejoin above. After a restore and a
      // reset, the Mac starts over (the quiet period's last resort), signing the laptop out; the
      // laptop, its line gone, joins by a rotation. Its write lost a race with another (409) and
      // rejoin gave up; once it did go in, the Mac, which no longer counts the laptop in, couldn't
      // check the new key and sent nothing. Rejoin now tries again from the new latest (the server
      // takes the grant only with the write), and the Mac's "couldn't check" alert asks for her
      // password, as the app does: she enters it there too.
      "a computer that rejoins by a rotation after another started over: it tries again on a race, and the other takes the new key with her password",
      [
        { op: "remove", a: 253, b: 443 }, { op: "snapshot", a: 343, b: 902 }, { op: "race", a: 794, b: 267 }, { op: "addByKey", a: 667, b: 407 },
        { op: "unlock", a: 798, b: 509 }, { op: "restore", a: 363, b: 56 }, { op: "remove", a: 18, b: 296 }, { op: "steal", a: 548, b: 633 },
        { op: "newRecoveryKey", a: 192, b: 266 },
      ],
    ],
  ];
  for (const [name, steps] of found) {
    it(name, async () => {
      // On a failure, the steps as they ran and the world's notes say what happened.
      const { violation, log, notes } = await trace(steps, { extended: true });
      expect(violation?.message ?? null, [...log, ...notes].join("\n")).toBeNull();
    }, 60_000);
  }
});

describe("scenario simulator, a known issue (todo.md)", () => {
  // Found at scale (extended seed 100339, 60 steps), and reproduced with no reset at all. The server
  // lies about Bob's key; the person accepts the lie on one computer while the Mac keeps Bob's real
  // key and sends to it; the thief, holding the laptop, writes Bob's entry over with a key of its
  // own dated ahead; the Mac keeps its own view, but no version holds the key it sealed to (an entry
  // dated ahead isn't written over, as another computer's acceptance isn't). Reinstalled, the Mac
  // can't read what it sent. Removing the stolen computer first prevents it. When this passes, the
  // issue is fixed: move it to the reproductions above.
  it.fails("a stolen computer's entry dated ahead, then a reinstall: the Mac can't read what it sent Bob", async () => {
    const { violation } = await trace([
      { op: "addByKey", a: 524, b: 507 }, { op: "lie", a: 624, b: 470 }, { op: "race", a: 297, b: 466 }, { op: "steal", a: 427, b: 720 },
      { op: "remove", a: 492, b: 597 }, { op: "aliceSends", a: 341, b: 60 }, { op: "hostileWrite", a: 237, b: 464 }, { op: "reinstall", a: 660, b: 402 },
    ], { extended: true });
    expect(violation?.message ?? null).toBeNull();
  }, 60_000);
});
