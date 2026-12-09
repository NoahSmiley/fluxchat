// Reading a conversation with every key that might open it (docs/E2EE.md, "Reading"): each of
// my keys with each key the other person has had, plus conversation keys they re-shared. A v1
// message names no key, so they are tried in turn, the one that last worked first; AES-GCM
// rejects a wrong key outright, so a wrong guess costs one failed decryption. A v2 message names
// its two keys, so only that pair is tried (and the re-shared keys), and only for the message it
// is: its id, sender and conversation.
import { decrypt, decryptV2, deriveDMKey, messageHeader, type MessageHeader } from "@/lib/crypto.js";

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

/** The message being read, as the server delivers it: its id and sender, and who is reading. */
export interface Reading {
  messageId: string;
  senderId: string;
  /** The user reading it. */
  me: string;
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

  /** Whether `id` is one of my keys here. */
  holds(id: string): boolean {
    return this.mine.some((m) => m.id === id);
  }

  /** The id of their key that opened the last message, if a key of theirs did. */
  openedWith(): string | null {
    const [mine, theirs] = this.lastWorking?.split("|") ?? [];
    return mine && mine !== "direct" ? (theirs ?? null) : null;
  }

  /**
   * The text, or null when no key opens it. A v2 message opens only as `reading` (a v2 message
   * without one, or under another id than the one it names, opens nothing).
   */
  async open(sealed: string, reading?: Reading): Promise<string | null> {
    return (await this.openWith(sealed, reading))?.text ?? null;
  }

  /** As open(), with the id of my key that opened it (null for a re-shared conversation key). */
  async openWith(sealed: string, reading?: Reading): Promise<{ text: string; mine: string | null } | null> {
    const header = messageHeader(sealed);
    if (header) {
      if (!reading || header.id !== reading.messageId) return null;
      const text = await this.openV2(sealed, header, reading);
      return text === null ? null : { text, mine: this.lastWorking?.startsWith("direct|") ? null : (this.lastWorking?.split("|")[0] ?? null) };
    }
    for (const candidate of this.candidates()) {
      try {
        const text = await decrypt(sealed, await candidate.key());
        this.lastWorking = candidate.id;
        return { text, mine: candidate.id.startsWith("direct|") ? null : candidate.id.split("|")[0] };
      } catch {
        // Not this key.
      }
    }
    return null;
  }

  /** The pair of keys a v2 message names, as mine and theirs for this reader. */
  private named(header: MessageHeader, reading: Reading, theirs: TheirKey[]): { mine: MyKey; theirs: TheirKey } | null {
    const [mineId, theirsId] = reading.senderId === reading.me ? [header.from, header.to] : [header.to, header.from];
    const mine = this.mine.find((m) => m.id === mineId);
    const their = theirs.find((t) => t.id === theirsId);
    return mine && their ? { mine, theirs: their } : null;
  }

  private async openV2(sealed: string, header: MessageHeader, reading: Reading): Promise<string | null> {
    const context = { dmChannelId: this.dmChannelId, senderId: reading.senderId };
    const pair = this.named(header, reading, this.theirs);
    if (pair) {
      try {
        const text = await decryptV2(sealed, await this.pairKey(pair.mine, pair.theirs), context);
        this.lastWorking = `${pair.mine.id}|${pair.theirs.id}`;
        return text;
      } catch {
        // Not sealed by this pair for this message.
      }
    }
    for (const [i, key] of this.direct.entries()) {
      try {
        const text = await decryptV2(sealed, key, context);
        this.lastWorking = `direct|${i}`;
        return text;
      } catch {
        // Not this key.
      }
    }
    return null;
  }

  /** A message that only one of the untrusted keys opens: its text, and which key it was. */
  async openUntrusted(sealed: string, reading?: Reading): Promise<{ text: string; keyId: string } | null> {
    const header = messageHeader(sealed);
    if (header) {
      const pair = reading && header.id === reading.messageId ? this.named(header, reading, this.untrusted) : null;
      if (!pair || !reading) return null;
      try {
        const context = { dmChannelId: this.dmChannelId, senderId: reading.senderId };
        return { text: await decryptV2(sealed, await this.pairKey(pair.mine, pair.theirs), context), keyId: pair.theirs.id };
      } catch {
        return null;
      }
    }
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
