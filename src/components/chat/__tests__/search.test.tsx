import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Message } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  searchServerMessages: vi.fn(),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { ChatHeader } from "@/components/chat/ChatHeader.js";
import { SearchBar } from "@/components/chat/SearchBar.js";
import { MessageList } from "@/components/chat/MessageList.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();
// jsdom lays nothing out; the list scrolls results to the top.
Element.prototype.scrollTo ??= function scrollTo() {};

const INITIAL = useChatStore.getState();
const result = (id: string, content: string): Message => ({ id, channelId: "ch1", senderId: "u2", content, createdAt: "2026-12-06T09:00:00Z" });

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({ activeServerId: "s1", activeChannelId: "ch1", messagesLoad: "done" });
});

function typeInto(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("search", () => {
  it("keeps the query in the field while the search runs and once the results are in", async () => {
    let answer!: (r: { items: Message[] }) => void;
    vi.mocked(api.searchServerMessages).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
    render(<SearchBar />);
    const input = container.querySelector<HTMLInputElement>(".search-bar-input")!;

    typeInto(input, "stream");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(input.value).toBe("stream");

    await act(async () => answer({ items: [result("m1", "two streams")] }));
    expect(input.value).toBe("stream");

    // Back to the channel: the field empties with the search.
    await act(async () => useChatStore.getState().clearSearch());
    expect(input.value).toBe("");
  });

  it("marks the words that matched, and says once that nothing did", async () => {
    useChatStore.setState({ searchQuery: "stream", searchResults: [result("m1", "two streams pinned"), result("m2", "upstream")] });
    render(<><ChatHeader /><MessageList /></>);
    await act(async () => {});

    expect([...container.querySelectorAll("mark.msg-hit")].map((m) => m.textContent)).toEqual(["streams"]);
    expect(container.querySelector(".search-results-banner")!.textContent).toContain("2 results");

    await act(async () => useChatStore.setState({ searchQuery: "xylophone", searchResults: [] }));
    expect(container.textContent!.match(/No results|No messages match/g)).toEqual(["No results"]);
  });
});
