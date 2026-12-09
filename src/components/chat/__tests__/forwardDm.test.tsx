import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel, DMMessage, Message, WSClientEvent } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getDMChannels: vi.fn(async () => []),
  getChannels: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));
const { encryptDM } = vi.hoisted(() => ({ encryptDM: vi.fn(async () => "v2:sealed-for-maya") }));
vi.mock("@/stores/crypto.js", () => ({
  useCryptoStore: { getState: () => ({ mode: "ready", encryptDM, dmsOpened: vi.fn() }), subscribe: vi.fn() },
}));

import { gateway } from "@/lib/ws.js";
import { RemovalLost, SendHeld } from "@/lib/dm-keys/account.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useChatNotice } from "@/stores/chat/notice.js";
import { useDMStore } from "@/stores/dm/index.js";
import { ForwardDialog, openForward, openForwardFromDm } from "@/components/chat/forward/ForwardDialog.js";
import { forwardText } from "@/components/chat/forward/forwardText.js";
import { render, setupRender } from "@/test/render.js";

setupRender();

const channel = (id: string): Channel => ({
  id, serverId: "s1", name: id, type: "text", bitrate: null, parentId: null, position: 0, isRoom: false, creatorId: null, isLocked: false, createdAt: "",
});
const INITIAL_CHAT = useChatStore.getState();
const INITIAL_DM = useDMStore.getState();
const sent = () => vi.mocked(gateway.send).mock.calls.map(([event]) => event as WSClientEvent);
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const button = (label: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent === label)!;
const choose = (name: string) => [...dialog().querySelectorAll<HTMLLabelElement>(".fwd-destination")]
  .find((l) => l.querySelector(".fwd-destination-name")!.textContent === name)!.click();

/** maya's message to tim in their DM, as tim's app decrypted it. */
const fromMaya: DMMessage = { id: "d1", dmChannelId: "dm-maya", senderId: "u3", ciphertext: "v2:...", mlsEpoch: 1, createdAt: "2026-12-06T08:02:00.000Z" };

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL_CHAT, true);
  useDMStore.setState(INITIAL_DM, true);
  useAuthStore.setState({ user: { id: "u2", email: "tim@test.com", username: "tim" } });
  useChatStore.setState({
    activeServerId: "s1", activeChannelId: "general", channels: [channel("general"), channel("clips")],
    servers: [{ id: "s1", name: "flux", ownerId: "u1", createdAt: "", role: "member" }],
    members: [
      { userId: "u1", serverId: "s1", role: "owner", joinedAt: "", username: "noah", image: null, bannerCss: null },
      { userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "tim", image: null, bannerCss: null },
    ],
  });
  useDMStore.setState({ dmChannels: [{ id: "dm-maya", otherUser: { id: "u3", username: "maya", image: null }, createdAt: "" }] });
  render(<ForwardDialog />);
});

describe("forwarding out of a direct message", () => {
  it("into a channel asks first, then sends what this app read of it", async () => {
    await act(async () => openForwardFromDm(fromMaya, "meet at 8, don't be late"));
    await act(async () => choose("clips"));
    await act(async () => button("Forward").click());

    expect(dialog().textContent).toContain(
      "This message is end-to-end encrypted. If you forward it to clips, the server and everyone in clips can read it.",
    );
    expect(gateway.send).not.toHaveBeenCalled();
    // Back goes back to the choice; Forward again sends.
    await act(async () => button("Back").click());
    expect(dialog().querySelector(".fwd-destinations")).not.toBeNull();
    await act(async () => button("Forward").click());
    await act(async () => button("Forward").click());

    expect(sent()).toEqual([{
      type: "forward_message", messageId: "d1", channelId: "clips",
      snapshot: { authorName: "maya", content: "meet at 8, don't be late", createdAt: "2026-12-06T08:02:00.000Z" },
    }]);
    expect(encryptDM).not.toHaveBeenCalled();
  });

  it("into another DM stays sealed, with no question, and a forward's text keeps its original", async () => {
    useDMStore.setState((s) => ({ dmChannels: [...s.dmChannels, { id: "dm-noah", otherUser: { id: "u1", username: "noah", image: null }, createdAt: "" }] }));
    const forwarded = forwardText({ authorName: "jordan", place: "general", createdAt: "2026-12-06T17:41:00.000Z", content: "two streams pinned" });
    await act(async () => openForwardFromDm({ ...fromMaya, id: "d2" }, forwarded));
    await act(async () => choose("noah"));
    await act(async () => button("Forward").click());

    expect(encryptDM).toHaveBeenCalledWith("dm-noah", "u1", forwarded);
    expect(sent()).toEqual([expect.objectContaining({ type: "send_dm", dmChannelId: "dm-noah", ciphertext: "v2:sealed-for-maya" })]);
  });

  it("into your notes stays sealed, the notes marked as yours, and says it went to your notes", async () => {
    useDMStore.setState((s) => ({ dmChannels: [...s.dmChannels, { id: "dm-tim", otherUser: { id: "u2", username: "tim", image: null }, createdAt: "" }] }));
    await act(async () => openForwardFromDm({ ...fromMaya, id: "d3" }, "keep this"));
    const yours = [...dialog().querySelectorAll(".fwd-destination")].find((l) => l.querySelector(".fwd-destination-name")!.textContent === "tim")!;
    expect(yours.querySelector(".fwd-destination-category")?.textContent).toBe("You");
    await act(async () => choose("tim"));
    await act(async () => button("Forward").click());

    expect(encryptDM).toHaveBeenCalledWith("dm-tim", "u2", expect.stringContaining("keep this"));
    expect(sent()).toEqual([expect.objectContaining({ type: "send_dm", dmChannelId: "dm-tim" })]);
    expect(useChatNotice.getState().notice?.text).toBe("Forwarded to your notes.");
  });
});

describe("forwarding into a direct message", () => {
  const withPhoto: Message = {
    id: "m1", channelId: "general", senderId: "u1", content: "the plan for friday @tim", createdAt: "2026-12-06T17:41:00.000Z",
    attachments: [{ id: "a1", filename: "plan.png", contentType: "image/png", size: 3 }],
  };

  it("seals the forward's text form through the DM store, never sends it to the server as text, and says the files stay", async () => {
    await act(async () => openForward(withPhoto));
    expect(dialog().querySelector(".fwd-note")).toBeNull();
    await act(async () => choose("maya"));
    expect(dialog().querySelector(".fwd-note")!.textContent).toBe("Direct messages carry only text, so its files aren't forwarded.");
    const note = dialog().querySelector<HTMLInputElement>('input[aria-label="Add a message"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, "for friday");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Forward").click());

    const text = forwardText({ authorName: "noah", place: "general", createdAt: withPhoto.createdAt, content: withPhoto.content });
    expect(encryptDM.mock.calls).toEqual([["dm-maya", "u3", text], ["dm-maya", "u3", "for friday"]]);
    expect(sent().map((e) => e.type)).toEqual(["send_dm", "send_dm"]);
    // Nothing the server can read: no plaintext in anything sent.
    const wire = JSON.stringify(sent());
    expect(wire).not.toContain("the plan for friday");
    expect(wire).not.toContain("for friday");
    expect(document.querySelector("[role=dialog]")?.getAttribute("data-state") ?? "closed").not.toBe("open");
  });

  it("sends nothing while the DM keys hold sends to that person, and says why, the dialog open", async () => {
    for (const held of [new SendHeld(), new RemovalLost()]) {
      vi.mocked(gateway.send).mockClear();
      encryptDM.mockRejectedValueOnce(held);
      await act(async () => openForward(withPhoto));
      await act(async () => choose("maya"));
      await act(async () => button("Forward").click());

      expect(sent()).toEqual([]);
      expect(dialog().querySelector("[role=alert]")!.textContent).toBe(held.message);
    }
  });

  it("isn't offered for a message with no text, which a DM can't carry", async () => {
    await act(async () => openForward({ ...withPhoto, content: " " }));
    expect([...dialog().querySelectorAll(".fwd-destination-name")].map((l) => l.textContent)).toEqual(["general", "clips"]);
    expect(dialog().textContent).toContain("Direct messages carry only text.");
  });
});
