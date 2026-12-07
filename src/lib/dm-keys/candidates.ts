// Reading a conversation with every key that might open it (docs/E2EE.md, "Reading"): each of
// my keys with each key the other person has had, plus conversation keys they re-shared. A
// message names no key, so they are tried in turn, the one that last worked first; AES-GCM
// rejects a wrong key outright, so a wrong guess costs one failed decryption.
import { decrypt, deriveDMKey } from "@/lib/crypto.js";

export interface MyKey {
  id: string;
  privateKey: CryptoKey;
}

export interface TheirKey {
  id: string;
  publicKey: CryptoKey;
}

interface Candidate {
  id: string;
  key: () => Promise<CryptoKey>;
}

export class Conversation {
  private readonly derived = new Map<string, Promise<CryptoKey>>();
  private lastWorking: string | null = null;

  /**
   * `mine` and `theirs` in order of likelihood: current keys first. `untrusted` are keys in their
   * history never seen for them here (docs/E2EE.md, "Reading"): a message only they open isn't
   * shown as theirs.
   */
  constructor(
    readonly dmChannelId: string,
    private readonly mine: MyKey[],
    private readonly theirs: TheirKey[],
    private readonly direct: CryptoKey[] = [],
    private readonly untrusted: TheirKey[] = [],
  ) {}

  /** The conversation key for one of my keys and one of theirs. */
  pairKey(mine: MyKey, theirs: TheirKey): Promise<CryptoKey> {
    const id = `${mine.id}|${theirs.id}`;
    let key = this.derived.get(id);
    if (!key) {
      key = deriveDMKey(mine.privateKey, theirs.publicKey, this.dmChannelId);
      this.derived.set(id, key);
    }
    return key;
  }

  private candidates(): Candidate[] {
    const all: Candidate[] = [];
    for (const m of this.mine) for (const t of this.theirs) all.push({ id: `${m.id}|${t.id}`, key: () => this.pairKey(m, t) });
    this.direct.forEach((key, i) => all.push({ id: `direct|${i}`, key: async () => key }));
    const last = all.findIndex((c) => c.id === this.lastWorking);
    if (last > 0) all.unshift(...all.splice(last, 1));
    return all;
  }

  /** The id of their key that opened the last message, if a key of theirs did. */
  openedWith(): string | null {
    const [mine, theirs] = this.lastWorking?.split("|") ?? [];
    return mine && mine !== "direct" ? (theirs ?? null) : null;
  }

  /** The text, or null when no key opens it. */
  async open(sealed: string): Promise<string | null> {
    for (const candidate of this.candidates()) {
      try {
        const text = await decrypt(sealed, await candidate.key());
        this.lastWorking = candidate.id;
        return text;
      } catch {
        // Not this key.
      }
    }
    return null;
  }

  /** A message that only one of the untrusted keys opens: its text, and which key it was. */
  async openUntrusted(sealed: string): Promise<{ text: string; keyId: string } | null> {
    for (const m of this.mine) {
      for (const t of this.untrusted) {
        try {
          return { text: await decrypt(sealed, await this.pairKey(m, t)), keyId: t.id };
        } catch {
          // Not this key.
        }
      }
    }
    return null;
  }

  /** Every conversation key that doesn't involve `exceptTheirs`, as raw bytes: what a re-share hands over. */
  async earlierKeys(exceptTheirs: string): Promise<Uint8Array[]> {
    const out: Uint8Array[] = [];
    for (const m of this.mine) {
      for (const t of this.theirs) {
        if (t.id === exceptTheirs) continue;
        out.push(new Uint8Array(await crypto.subtle.exportKey("raw", await this.pairKey(m, t))));
      }
    }
    for (const key of this.direct) out.push(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
    return out;
  }
}
