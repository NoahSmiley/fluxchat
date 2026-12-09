// The keys kept for the people one talks to (docs/E2EE.md, "Key changes and the safety code").
// A first sighting is kept quietly, with every key in their history then. While someone isn't
// set up (0.6), their computers take turns, so each key they show is kept. Once they are set
// up, that is for good, and their key changes only when they start over or remove a computer:
// a different key is a change for the person here to accept, whatever else the server says.
import type { ContactKey } from "./ring.js";

/** Keys remembered per person. */
const MAX_SEEN = 256;

export interface Sighting {
  currentId: string;
  /** The current key as the server hands it out (base64 JWK). */
  currentWire: string;
  setUp: boolean;
  /** Every key in their history, as fetched. */
  historyIds: string[];
  at: string;
}

export type Observation =
  /** Keep this for them: a first sighting, or a 0.6 contact's key moving. */
  | { kind: "pin"; contact: ContactKey }
  /**
   * A set-up contact's key isn't the one accepted here: `contact` waits for the person. Nothing
   * about the new key is kept until they accept it, so a key the server shows once opens nothing.
   */
  | { kind: "changed"; contact: ContactKey }
  | { kind: "same" };

const unique = (ids: string[]) => [...new Set(ids)].slice(-MAX_SEEN);

/**
 * What a sighting of someone's keys means, given what is kept for them (`known`), the ids of
 * their keys that count on this computer (`trusted`; the ones kept for them when not given), and
 * the keys of theirs this computer saw them move on from (`movedOn`, LocalAccount.movedOn).
 */
export function observe(known: ContactKey | undefined, s: Sighting, trusted?: string[], movedOn?: string[]): Observation {
  if (!known) {
    return {
      kind: "pin",
      contact: { keyId: s.currentId, publicKey: s.currentWire, setUp: s.setUp, seenAt: s.at, seen: unique([...s.historyIds, s.currentId]) },
    };
  }
  const seen = trusted ?? known.seen ?? [known.keyId];
  if (known.setUp) {
    if (s.currentId === known.keyId) return { kind: "same" };
    // An older key of theirs named again (a server gone back, or pretending to): not a change. The
    // key accepted here stays theirs, and what is sent to them is sealed to it. So is one this
    // computer saw them move on from, though it was never accepted here (shown and then passed
    // by, or listed before the key accepted): set up, nobody goes back to an older key (a start
    // over, a removal, a rotation each make a new one), so it is never offered (review 9).
    if (seen.includes(s.currentId) || movedOn?.includes(s.currentId)) return { kind: "same" };
    // Accepted, the new key joins the ones kept, the old one with them (it opens earlier messages).
    return {
      kind: "changed",
      contact: {
        keyId: s.currentId, publicKey: s.currentWire, setUp: true, seenAt: s.at, seen: unique([...seen, known.keyId]),
        ...(known.opened && { opened: known.opened }),
      },
    };
  }
  // Setting up under a key never seen for them: not one of their 0.6 computers' keys, so worth a
  // warning like any change of a set-up key.
  if (s.setUp && !seen.includes(s.currentId) && s.currentId !== known.keyId) {
    return {
      kind: "changed",
      contact: {
        keyId: s.currentId, publicKey: s.currentWire, setUp: true, seenAt: s.at, seen: unique([...seen, known.keyId]),
        ...(known.opened && { opened: known.opened }),
      },
    };
  }
  const merged = unique([...seen, ...s.historyIds, s.currentId]);
  if (known.keyId === s.currentId && known.setUp === s.setUp && merged.length === seen.length) return { kind: "same" };
  return {
    kind: "pin",
    contact: { keyId: s.currentId, publicKey: s.currentWire, setUp: s.setUp, seenAt: s.at, seen: merged, ...(known.opened && { opened: known.opened }) },
  };
}

/** Ids of the keys of theirs that may open messages here. */
export function trustedIds(contact: ContactKey | undefined): Set<string> | null {
  return contact ? new Set([...(contact.seen ?? []), contact.keyId]) : null;
}
