// Linking a computer through a relay that may be hostile (docs/E2EE.md, "Linking a computer").
import { describe, expect, it } from "vitest";
import {
  LinkCommitmentMismatch, linkCommitment, LinkRequester, LinkResponder, type LinkMessage, type LinkSend,
} from "../link.js";
import { linkCode } from "../codes.js";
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
  return { sender, take };
}

describe("linking", () => {
  it("shows the same code on both computers and hands over the backup key", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start("Noah's MacBook", "macOS");
    const request = box.take("request");
    expect(request.to).toBeUndefined();
    expect(request.message).toMatchObject({ kind: "request", name: "Noah's MacBook", platform: "macOS" });

    const responder = new LinkResponder(box.sender(OLD), USER, NEW, request.message as Extract<LinkMessage, { kind: "request" }>);
    await responder.accept();
    const accept = box.take("accept");
    expect(accept.to).toBe(NEW);
    const newCode = await requester.accepted(OLD, (accept.message as { publicKey: string }).publicKey);
    const reveal = box.take("reveal");
    expect(reveal.to).toBe(OLD);
    const oldCode = await responder.revealed(NEW, (reveal.message as { publicKey: string }).publicKey);
    expect(newCode).toMatch(/^\d{5} \d{5}$/);
    expect(oldCode).toBe(newCode);

    await responder.confirm({ backupKey, version: 4 });
    const payload = box.take("payload");
    expect(payload.to).toBe(NEW);
    const received = await requester.received(OLD, (payload.message as { sealed: string }).sealed);
    expect([...received.backupKey]).toEqual([...backupKey]);
    expect(received.version).toBe(4);
    // The backup key never travels readable.
    expect(JSON.stringify(payload.message)).not.toContain(toBase64(backupKey));
    // A second computer answering late is ignored; a payload from a stranger is refused.
    expect(await requester.accepted(3, (accept.message as { publicKey: string }).publicKey)).toBeNull();
    await expect(requester.received(3, (payload.message as { sealed: string }).sealed)).rejects.toThrow();
  });

  it("shows different codes when someone in the middle swaps the keys", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start("New", "Windows");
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
    const oldCode = await responder.revealed(NEW, toBase64(towardOld));

    // Each side's code comes from the keys it saw; the relay fixed its keys before seeing the
    // other side's, so the two codes match only by chance (1 in 10^10).
    expect(newCode).toMatch(/^\d{5} \d{5}$/);
    expect(oldCode).toMatch(/^\d{5} \d{5}$/);
    expect(newCode).not.toBe(oldCode);
    expect(oldCode).not.toBe(await linkCode(towardOld, towardNew, request.requestId));
  });

  it("refuses a revealed key that isn't the one committed to, before any code", async () => {
    const box = mailbox();
    const requester = new LinkRequester(box.sender(NEW), USER);
    await requester.start("New", "Windows");
    const request = box.take("request").message as Extract<LinkMessage, { kind: "request" }>;
    const responder = new LinkResponder(box.sender(OLD), USER, NEW, request);
    await responder.accept();
    box.take("accept");

    // The relay waited for the old computer's key, then reveals one it picked instead.
    const swapped = await rawPublic((await generateEcdhPair()).publicKey);
    await expect(responder.revealed(NEW, toBase64(swapped))).rejects.toBeInstanceOf(LinkCommitmentMismatch);
    // A reveal from another connection is refused too.
    await expect(responder.revealed(5, toBase64(swapped))).rejects.toBeInstanceOf(LinkCommitmentMismatch);
    // Nothing can be handed over without a code compared.
    await expect(responder.confirm({ backupKey, version: 1 })).rejects.toThrow();
    expect(() => box.take("payload")).toThrow();
  });
});
