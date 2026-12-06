// Linking a new computer from one already set up (docs/E2EE.md, "Linking a computer"). Both
// make a temporary P-256 key. The new computer first commits to its key (a SHA-256 hash), the
// old one answers with its key, and only then does the new one reveal its key, which must match
// the commitment. Both show a 10-digit code from the two keys and the request id; the person
// checks they match and confirms on the old computer, which sends the backup key sealed under
// the two temporary keys. Committing first stops a server in the middle from trying keys until
// the two codes happen to match: each side's code is fixed before it can see the other's key.
// Messages travel over the gateway between connections of the same account (dm_link).
import { linkCode } from "./codes.js";
import {
  aad, concat, ecdh, fromBase64, generateEcdhPair, hkdfAesKey, importRawPublic, open, randomBytes, rawPublic, seal, sha256,
  toBase64, toBase64Url, utf8,
} from "./primitives.js";

const LABEL = "flux-dm-link-v1";
/** A request no one finishes is dropped after this long. */
export const LINK_TIMEOUT_MS = 5 * 60_000;

export type LinkMessage =
  | { kind: "request"; requestId: string; commitment: string; name: string; platform: string }
  | { kind: "accept"; requestId: string; publicKey: string }
  | { kind: "reveal"; requestId: string; publicKey: string }
  | { kind: "payload"; requestId: string; sealed: string }
  | { kind: "cancel"; requestId: string }
  | { kind: "done"; requestId: string };

/** Sends a linking message to one connection of the account, or to all its others. */
export type LinkSend = (message: LinkMessage, to?: number) => void;

/** What the old computer hands over: the backup key, and the version it opens. */
export interface LinkPayload {
  backupKey: Uint8Array;
  version: number;
}

/** The revealed key doesn't match what the new computer committed to: someone swapped it. */
export class LinkCommitmentMismatch extends Error {
  constructor() {
    super("The other computer's key doesn't match what it promised");
  }
}

/** SHA-256 over the label, the request id and the new computer's temporary key (its point). */
export function linkCommitment(requestId: string, key: Uint8Array): Promise<Uint8Array> {
  return sha256(utf8(LABEL), new Uint8Array(1), utf8(requestId), new Uint8Array(1), key);
}

async function payloadCipher(own: CryptoKeyPair, theirs: Uint8Array, requestId: string, newKey: Uint8Array, oldKey: Uint8Array) {
  const shared = await ecdh(own.privateKey, await importRawPublic(theirs));
  return hkdfAesKey(shared, LABEL, concat(utf8(requestId), newKey, oldKey));
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The new computer's side. */
export class LinkRequester {
  readonly requestId = toBase64Url(randomBytes(16));
  /** The old computer that answered first; later answers are ignored. */
  peer: number | null = null;
  private keys: CryptoKeyPair | null = null;
  private own: Uint8Array | null = null;
  private theirs: Uint8Array | null = null;

  constructor(private readonly send: LinkSend, private readonly userId: string) {}

  /** Asks the account's other computers. */
  async start(name: string, platform: string): Promise<void> {
    this.keys = await generateEcdhPair();
    this.own = await rawPublic(this.keys.publicKey);
    const committed = toBase64(await linkCommitment(this.requestId, this.own));
    this.send({ kind: "request", requestId: this.requestId, commitment: committed, name, platform });
  }

  /** An old computer answered with its key: reveal ours to it. Returns the code to show. */
  async accepted(from: number, publicKey: string): Promise<string | null> {
    if (this.peer !== null || !this.own) return null;
    this.peer = from;
    this.theirs = fromBase64(publicKey);
    this.send({ kind: "reveal", requestId: this.requestId, publicKey: toBase64(this.own) }, from);
    return linkCode(this.own, this.theirs, this.requestId);
  }

  /** The old computer confirmed and sent the backup key. */
  async received(from: number, sealed: string): Promise<LinkPayload> {
    if (from !== this.peer || !this.keys || !this.own || !this.theirs) throw new Error("not from the computer being linked");
    const cipher = await payloadCipher(this.keys, this.theirs, this.requestId, this.own, this.theirs);
    const plain = JSON.parse(new TextDecoder().decode(await open(cipher, sealed, aad(LABEL, this.requestId, this.userId))));
    return { backupKey: fromBase64(plain.backupKey), version: plain.version };
  }
}

/** The side of a computer already set up, answering one request. */
export class LinkResponder {
  private keys: CryptoKeyPair | null = null;
  private own: Uint8Array | null = null;
  private theirs: Uint8Array | null = null;

  constructor(
    private readonly send: LinkSend,
    private readonly userId: string,
    readonly requester: number,
    readonly request: Extract<LinkMessage, { kind: "request" }>,
  ) {}

  get requestId() {
    return this.request.requestId;
  }

  /** Answers with this side's temporary key. */
  async accept(): Promise<void> {
    this.keys = await generateEcdhPair();
    this.own = await rawPublic(this.keys.publicKey);
    this.send({ kind: "accept", requestId: this.requestId, publicKey: toBase64(this.own) }, this.requester);
  }

  /**
   * The new computer revealed its key. Refused (LinkCommitmentMismatch) unless it is the one
   * committed to; otherwise returns the code to show.
   */
  async revealed(from: number, publicKey: string): Promise<string> {
    if (from !== this.requester || !this.own) throw new LinkCommitmentMismatch();
    const key = fromBase64(publicKey);
    if (!equal(await linkCommitment(this.requestId, key), fromBase64(this.request.commitment))) throw new LinkCommitmentMismatch();
    this.theirs = key;
    return linkCode(key, this.own, this.requestId);
  }

  /** The person confirmed the codes match: send the backup key. */
  async confirm(payload: LinkPayload): Promise<void> {
    if (!this.keys || !this.own || !this.theirs) throw new Error("the codes were not compared");
    const cipher = await payloadCipher(this.keys, this.theirs, this.requestId, this.theirs, this.own);
    const body = utf8(JSON.stringify({ backupKey: toBase64(payload.backupKey), version: payload.version }));
    this.send({ kind: "payload", requestId: this.requestId, sealed: await seal(cipher, body, aad(LABEL, this.requestId, this.userId)) }, this.requester);
  }
}
