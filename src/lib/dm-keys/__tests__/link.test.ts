// Linking a computer through a relay that may be hostile (docs/E2EE.md, "Linking a computer").
import { describe, expect, it } from "vitest";
import {
  isConfirmedLink, LinkCodeMismatch, LinkCommitmentMismatch, linkCommitment, LinkConfirmMismatch, LinkRequester, LinkResponder, parseLinkMessage,
  type LinkMessage, type LinkSend,
} from "../link.js";
import { generateEcdhPair, rawPublic, toBase64 } from "../primitives.js";

const NEW = 1;
const OLD = 2;
const USER = "user-1";
const backupKey = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

/** Messages as a relay delivers them: what each side sent, in order. */
function mailbox() {
  const sent: { from: number; message: LinkMessage; to?: number }[] = [];
  const sender = (from: number): LinkSend => (message, to) => sent.push({ from, message, to });
  const take = (kind: LinkMessage["kind"]) => {
    const i = sent.findIndex((s) => s.message.kind === kind);
    if (i < 0) throw new Error(`no ${kind}`);
    return sent.splice(i, 1)[0];
  };
  return { sender, take, sent };
}

describe("linking", () => {
  it("hands over the backup key once the new computer's code is typed on the old one, and the old one's on the new one", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start();
    const request = box.take("request");
    expect(request.to).toBeUndefined();
    // Nothing about the computer travels in the clear: its name goes into the ring, sealed.
    expect(Object.keys(request.message).sort()).toEqual(["commitment", "kind", "requestId"]);

    const responder = new LinkResponder(box.sender(OLD), USER, NEW, request.message as Extract<LinkMessage, { kind: "request" }>);
    await responder.accept();
    const accept = box.take("accept");
    expect(accept.to).toBe(NEW);
    const newCode = await requester.accepted(OLD, (accept.message as { publicKey: string }).publicKey);
    const reveal = box.take("reveal");
    expect(reveal.to).toBe(OLD);
    await responder.revealed(NEW, (reveal.message as { publicKey: string }).publicKey);
    expect(newCode).toMatch(/^\d{5} \d{5}$/);

    // A wrong code sends nothing; the right one, typed any way, sends the key.
    const wrong = newCode!.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    await expect(responder.confirm({ backupKey, version: 4 }, wrong)).rejects.toBeInstanceOf(LinkCodeMismatch);
    expect(() => box.take("payload")).toThrow();
    const oldCode = await responder.confirm({ backupKey, version: 4 }, newCode!.replace(" ", "-"));
    expect(oldCode).toMatch(/^\d{5} \d{5}$/);
    expect(oldCode).not.toBe(newCode);
    const payload = box.take("payload");
    expect(payload.to).toBe(NEW);
    const received = await requester.received(OLD, (payload.message as { sealed: string }).sealed);
    expect([...received.backupKey]).toEqual([...backupKey]);
    expect(received.version).toBe(4);
    // Held until the person types the old computer's code here: a wrong one confirms nothing, nor
    // does the new computer's own code typed back.
    expect(isConfirmedLink(received as never, backupKey, 4)).toBe(false);
    const wrongBack = oldCode.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    await expect(requester.confirm(wrongBack)).rejects.toBeInstanceOf(LinkConfirmMismatch);
    await expect(requester.confirm(newCode!)).rejects.toBeInstanceOf(LinkConfirmMismatch);
    const confirmed = await requester.confirm(oldCode.replace(" ", ""));
    expect([...confirmed.backupKey]).toEqual([...backupKey]);
    expect(isConfirmedLink(confirmed, backupKey, 4)).toBe(true);
    expect(isConfirmedLink(confirmed, backupKey, 5)).toBe(false);
    expect(isConfirmedLink({ ...confirmed }, backupKey, 4)).toBe(false);
    // The backup key never travels readable.
    expect(JSON.stringify(payload.message)).not.toContain(toBase64(backupKey));
    // A second computer answering late is ignored; a payload from a stranger is refused.
    expect(await requester.accepted(3, (accept.message as { publicKey: string }).publicKey)).toBeNull();
    await expect(requester.received(3, (payload.message as { sealed: string }).sealed)).rejects.toThrow();
  });

  it("sends nothing when someone in the middle swaps the keys: the code typed isn't the old computer's", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start();
    const request = box.take("request").message as Extract<LinkMessage, { kind: "request" }>;

    // The relay answers the new computer with a key of its own, and asks the old computer
    // with another key, committed to properly, so the old computer's check passes.
    const towardNew = await rawPublic((await generateEcdhPair()).publicKey);
    const towardOld = await rawPublic((await generateEcdhPair()).publicKey);
    const forged = { ...request, commitment: toBase64(await linkCommitment(request.requestId, towardOld)) };
    const responder = new LinkResponder(box.sender(OLD), USER, NEW, forged);
    await responder.accept();
    box.take("accept");
    const newCode = await requester.accepted(OLD, toBase64(towardNew));
    box.take("reveal");
    await responder.revealed(NEW, toBase64(towardOld));

    // The person types what the new computer shows; the old one worked its code out from the
    // keys it saw, which the relay fixed before seeing the other side's: they differ, but for
    // a 1 in 10^10 chance.
    await expect(responder.confirm({ backupKey, version: 1 }, newCode!)).rejects.toBeInstanceOf(LinkCodeMismatch);
    expect(() => box.take("payload")).toThrow();
  });

  it("takes nothing from a relay that answers the request itself: the person has no second code to type", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start();
    const request = box.take("request").message as Extract<LinkMessage, { kind: "request" }>;

    // The relay plays the old computer: it works out the first code from the keys it chose and
    // sends a backup key of its own. No computer of the person's shows anything.
    const relay = new LinkResponder(box.sender(OLD), USER, NEW, request);
    await relay.accept();
    const newCode = await requester.accepted(OLD, (box.take("accept").message as { publicKey: string }).publicKey);
    await relay.revealed(NEW, (box.take("reveal").message as { publicKey: string }).publicKey);
    const theirs = Uint8Array.from({ length: 32 }, () => 9);
    await relay.confirm({ backupKey: theirs, version: 7 }, newCode!);
    const received = await requester.received(OLD, (box.take("payload").message as { sealed: string }).sealed);
    // The person, asked for the other computer's code, has none: whatever they type, nothing is taken.
    for (const guess of ["00000 00000", newCode!, "12345 67890"]) {
      await expect(requester.confirm(guess)).rejects.toBeInstanceOf(LinkConfirmMismatch);
    }
    expect(isConfirmedLink(received as never, theirs, 7)).toBe(false);
  });

  it("refuses a revealed key that isn't the one committed to, before any code", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start();
    const request = box.take("request").message as Extract<LinkMessage, { kind: "request" }>;
    const responder = new LinkResponder(box.sender(OLD), USER, NEW, request);
    await responder.accept();
    box.take("accept");

    // The relay waited for the old computer's key, then reveals one it picked instead.
    const swapped = await rawPublic((await generateEcdhPair()).publicKey);
    await expect(responder.revealed(NEW, toBase64(swapped))).rejects.toBeInstanceOf(LinkCommitmentMismatch);
    // A reveal from another connection is refused too.
    await expect(responder.revealed(5, toBase64(swapped))).rejects.toBeInstanceOf(LinkCommitmentMismatch);
    // Nothing can be handed over without the new computer's code.
    await expect(responder.confirm({ backupKey, version: 1 }, "00000 00000")).rejects.toThrow();
    expect(() => box.take("payload")).toThrow();
  });

  it("takes only messages of the right shape from the relay", () => {
    const id = "aBc_-9";
    const key = toBase64(new Uint8Array(65));
    expect(parseLinkMessage({ kind: "request", requestId: id, commitment: toBase64(new Uint8Array(32)), name: { toString: 1 } }))
      .toEqual({ kind: "request", requestId: id, commitment: toBase64(new Uint8Array(32)) });
    expect(parseLinkMessage({ kind: "accept", requestId: id, publicKey: key })).toEqual({ kind: "accept", requestId: id, publicKey: key });
    expect(parseLinkMessage({ kind: "done", requestId: id })).toEqual({ kind: "done", requestId: id });
    for (const bad of [
      null, "request", { kind: "hello", requestId: id }, { kind: "cancel", requestId: "not an id!" }, { kind: "cancel" },
      { kind: "accept", requestId: id, publicKey: 5 }, { kind: "accept", requestId: id, publicKey: "x".repeat(200) },
      { kind: "request", requestId: id }, { kind: "payload", requestId: id, sealed: "not base64!" },
    ]) {
      expect(parseLinkMessage(bad)).toBeNull();
    }
  });
});
