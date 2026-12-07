// Stickers: the message form, the picker's tab, and the DM rule (docs/E2EE.md, "Links and
// search"): a DM never asks the server for one sticker's image alone.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Sticker } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getStickers: vi.fn(),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { stickerUrl, useStickerStore } from "@/stores/stickers.js";
import { renderMessage } from "@/components/chat/renderMessage.js";
import { MessageRow } from "@/components/chat/MessageRow.js";
import { StickerTab } from "@/components/chat/stickers/StickerTab.js";
import { Composer } from "@/components/chat/Composer.js";
import { useChatUi } from "@/components/chat/chatUiStore.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const SERVER = "srv";
function sticker(id: string, name: string, width = 320, height = 320): Sticker {
  return {
    id, serverId: SERVER, name, attachmentId: `att-${id}`, filename: `${name}.png`, contentType: "image/png",
    width, height, uploaderId: "u1", uploaderUsername: "noah", uploaderImage: null, createdAt: `2026-12-07T10:0${id.length}:00Z`,
  };
}
const WAVE = sticker("aaaa-1", "wave");
const PARTY = sticker("bbbb-2", "party parrot", 400, 200);
const CAT = sticker("cccc-3", "cat");
const SET = [WAVE, PARTY, CAT];
const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["noah", "tim"]) };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useChatStore.setState({ servers: [{ id: SERVER, name: "flux", ownerId: "u1", createdAt: "", role: "member" }], activeServerId: SERVER });
  useStickerStore.setState({ sets: { [SERVER]: SET } });
  vi.mocked(api.getStickers).mockResolvedValue(SET);
});

describe("a sticker message", () => {
  it("shows the image in a 160px box of its own shape, its name on hover; one no longer in the set says Sticker", () => {
    const row = (id: string, content: string, compact = false) => (
      <MessageRow
        key={id}
        message={{ id, content, createdAt: "2026-12-07T10:00:00Z" }}
        body={renderMessage(content, ctx)}
        head
        authorName="tim"
        authorImage={null}
        replyAuthorImage={null}
        mentionsMe={false}
        own={false}
        channelLabel={compact ? "general" : undefined}
        active={false}
        focusTarget={false}
        toolbar={undefined}
        onHover={() => {}}
        onContextMenu={() => {}}
        onKeyDown={() => {}}
      />
    );
    render(<div>{row("m1", "<sticker:bbbb-2>")}{row("m2", "<sticker:gone-9>")}{row("m3", "<sticker:aaaa-1>", true)}{row("m4", "hi <sticker:aaaa-1>")}</div>);

    const party = container.querySelector<HTMLElement>('[data-message-id="m1"] .msg-sticker')!;
    expect(party.style.width).toBe("160px");
    expect(party.style.height).toBe("80px");
    const img = party.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(stickerUrl(PARTY));
    expect(img.alt).toBe("Sticker: party parrot");
    expect(container.querySelector('[data-message-id="m1"] .msg-body')).toBeNull();

    expect(container.querySelector('[data-message-id="m2"]')!.textContent).toContain("Sticker");
    expect(container.querySelector('[data-message-id="m2"] .msg-sticker-gone')).not.toBeNull();
    expect(container.querySelector('[data-message-id="m2"] img')).toBeNull();

    // Search results: 64px.
    expect(container.querySelector<HTMLElement>('[data-message-id="m3"] .msg-sticker')!.style.width).toBe("64px");
    // Text around the token: ordinary text.
    expect(container.querySelector('[data-message-id="m4"] .msg-sticker')).toBeNull();
    expect(container.querySelector('[data-message-id="m4"] .msg-body')!.textContent).toBe("hi <sticker:aaaa-1>");
  });

});

describe("the picker's Stickers tab", () => {
  it("shows the set with the ones you sent lately first, searches by name, and sends one when picked", async () => {
    localStorage.setItem("flux-sticker-recents", JSON.stringify(["cccc-3"]));
    const onPick = vi.fn();
    render(<StickerTab onPick={onPick} />);
    await act(async () => {});
    const names = () => [...container.querySelectorAll(".xp-sticker")].map((b) => b.getAttribute("aria-label"));
    expect(names()).toEqual(["cat", "wave", "party parrot"]);
    // Every image of the set loads as the tab opens.
    expect([...container.querySelectorAll(".xp-sticker img")].map((i) => i.getAttribute("src"))).toEqual([CAT, WAVE, PARTY].map(stickerUrl));

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search stickers"]')!;
    expect(search.placeholder).toBe("Search stickers");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "PAR");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toEqual(["party parrot"]);
    // A search starts on its first match: Enter sends it.
    act(() => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onPick).toHaveBeenCalledWith(PARTY);
    expect(JSON.parse(localStorage.getItem("flux-sticker-recents")!)).toEqual(["bbbb-2", "cccc-3"]);

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "zzz");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("No stickers match");

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => container.querySelector<HTMLButtonElement>('.xp-sticker[aria-label="wave"]')!.click());
    expect(onPick).toHaveBeenLastCalledWith(WAVE);
  });

  it("says so when the server has none, and tells admins where to add them", async () => {
    useStickerStore.setState({ sets: { [SERVER]: [] } });
    vi.mocked(api.getStickers).mockResolvedValue([]);
    render(<StickerTab onPick={() => {}} />);
    await act(async () => {});
    expect(container.querySelector(".xp-empty")!.textContent).toBe("No stickers yet.");

    act(() => useChatStore.setState({ servers: [{ id: SERVER, name: "flux", ownerId: "u1", createdAt: "", role: "admin" }] }));
    expect(container.querySelector(".xp-empty")!.textContent).toBe("No stickers yet. Add them in Settings, Stickers.");
  });
});

describe("a sticker in a DM", () => {
  /** Images the app asked for, and a way to let them load. */
  let requested: string[] = [];
  let release: (() => void)[] = [];

  beforeEach(() => {
    requested = [];
    release = [];
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decoding = "auto";
      set src(url: string) {
        requested.push(url);
        release.push(() => this.onload?.());
      }
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks for every image of the set at once, and shows the sticker only after", async () => {
    useChatStore.setState({ activeServerId: null });
    const content = "<sticker:aaaa-1>";
    render(
      <MessageRow
        message={{ id: "d1", createdAt: "2026-12-07T10:00:00Z" }}
        dm
        body={renderMessage(content, ctx)}
        head
        authorName="tim"
        authorImage={null}
        replyAuthorImage={null}
        mentionsMe={false}
        own={false}
        active={false}
        focusTarget={false}
        toolbar={undefined}
        onHover={() => {}}
        onContextMenu={() => {}}
        onKeyDown={() => {}}
      />,
    );
    await act(async () => {});
    // The whole set is asked for; nothing that names the sticker alone.
    expect(requested.sort()).toEqual(SET.map(stickerUrl).sort());
    expect(container.querySelector(".msg-sticker img")).toBeNull();
    expect(container.querySelector(".msg-sticker")!.getAttribute("data-state")).toBe("loading");

    await act(async () => release.forEach((load) => load()));
    expect(container.querySelector(".msg-sticker img")!.getAttribute("src")).toBe(stickerUrl(WAVE));
    // From then on they come from the browser's cache: nothing more is asked for.
    expect(requested).toHaveLength(SET.length);
  });
});

describe("sending a sticker from the composer", () => {
  // What the emoji grid uses that jsdom lacks.
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollTo ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
  });
  afterEach(() => vi.unstubAllGlobals());

  it("goes out at once on its own, with the reply quote, and the draft stays", async () => {
    const send = vi.fn(() => true);
    const onSend = vi.fn(() => true);
    useChatUi.setState({ reply: { channelId: "ch1", messageId: "m0", author: "tim", content: "hi there" }, replyPing: true });
    render(<Composer draftKey="ch1" placeholder="Message general" onSend={onSend} memberNames={new Set(["tim"])} expressions={{ where: "channel", send }} />);
    const field = container.querySelector<HTMLElement>(".composer-field")!;
    act(() => {
      field.textContent = "half a thought";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Emoji"]')!.click());
    await vi.waitFor(() => expect(document.querySelector(".ep")).not.toBeNull());
    // The composer's picker has tabs; it opens on Emoji.
    const tabs = [...document.querySelectorAll<HTMLButtonElement>(".xp-tabs [role=radio]")];
    expect(tabs.map((t) => [t.textContent, t.getAttribute("aria-checked")])).toEqual([["Emoji", "true"], ["Stickers", "false"]]);
    act(() => tabs[1].click());
    await act(async () => {});
    act(() => document.querySelector<HTMLButtonElement>('.xp-sticker[aria-label="wave"]')!.click());
    await act(async () => {});

    expect(send).toHaveBeenCalledWith("> @tim: hi there\n<sticker:aaaa-1>");
    expect(onSend).not.toHaveBeenCalled();
    expect(field.textContent).toBe("half a thought");
    expect(useChatUi.getState().reply).toBeNull();
    expect(document.querySelector(".ep")).toBeNull();
  });

  it("isn't offered by the reaction picker, which stays emoji only", async () => {
    const { default: EmojiPicker } = await import("@/components/EmojiPicker.js");
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    render(<EmojiPicker placement="auto" anchor={anchor} onSelect={() => {}} onClose={() => {}} />);
    await act(async () => {});
    expect(document.querySelector(".ep")).not.toBeNull();
    expect(document.querySelector(".xp-tabs")).toBeNull();
    anchor.remove();
  });
});
