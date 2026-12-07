import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Poll } from "@/types/shared.js";

vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}), getStatus: () => "open" },
}));
vi.mock("@/lib/api/index.js", () => ({ getPoll: vi.fn(() => new Promise(() => {})), getStoredToken: vi.fn(() => null) }));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useChatStore } from "@/stores/chat/store.js";
import { PollCard } from "@/components/chat/polls/PollCard.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const NOW = new Date("2026-12-07T12:00:00Z").getTime();
const HOUR = 3_600_000;

function poll(overrides: Partial<Poll> = {}): Poll {
  return {
    question: "Movie night?",
    answers: ["Friday", "Saturday", "Sunday"],
    multi: false,
    endsAt: new Date(NOW + 24 * HOUR).toISOString(),
    ended: false,
    voterCount: 0,
    ...overrides,
  };
}

const names: Record<string, string> = { tim: "tim", maya: "maya", sam: "sam" };
const nameOf = (id: string) => names[id] ?? id;

function card(p: Poll, { own = false, selfId = "tim" } = {}) {
  render(<PollCard messageId="p1" poll={p} own={own} selfId={selfId} nameOf={nameOf} />);
}

const status = () => container.querySelector(".poll-status")?.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
const inputs = () => [...container.querySelectorAll<HTMLInputElement>(".poll-check")];
const click = (el: Element | undefined) => act(() => (el as HTMLElement).click());

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "noah", createdAt: "", role: "member" }], activeServerId: "s1" });
});
afterEach(() => vi.useRealTimers());

describe("PollCard", () => {
  it("before voting: answers to pick, Vote once one is, and how many have voted", () => {
    card(poll({ voterCount: 5 }));
    expect(container.querySelector(".poll-question")?.textContent).toBe("Movie night?");
    expect(container.querySelector(".poll-hint")?.textContent).toBe("Select one answer");
    expect(inputs().map((i) => i.type)).toEqual(["radio", "radio", "radio"]);
    expect(status()).toBe("5 votes · 24 hours left");
    // Before you vote you see no counts, only the total.
    expect(container.querySelector(".poll-numbers")).toBeNull();
    expect(button("Vote")?.disabled).toBe(true);
    expect(button("End poll")).toBeUndefined();

    click(inputs()[1]);
    expect(button("Vote")?.disabled).toBe(false);
    click(button("Vote"));
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_vote", messageId: "p1", answers: [1] });
    // Waiting for the server.
    expect(button("Vote")?.getAttribute("aria-busy")).toBe("true");
  });

  it("multiple choice: checkboxes, and every answer picked goes out", () => {
    card(poll({ multi: true }));
    expect(container.querySelector(".poll-hint")?.textContent).toBe("Select one or more answers");
    expect(inputs().every((i) => i.type === "checkbox")).toBe(true);
    click(inputs()[2]);
    click(inputs()[0]);
    click(button("Vote"));
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_vote", messageId: "p1", answers: [0, 2] });
  });

  it("voted: each answer's share, count and voters, yours marked, and Remove vote", () => {
    card(poll({
      voterCount: 3,
      results: [{ count: 2, voterIds: ["maya", "tim"] }, { count: 1, voterIds: ["sam"] }, { count: 0, voterIds: [] }],
    }));
    const rows = [...container.querySelectorAll<HTMLElement>(".poll-answer")];
    expect(rows.map((r) => r.querySelector(".poll-numbers")?.textContent)).toEqual(["267%", "133%", "00%"]);
    expect(rows.map((r) => r.querySelector<HTMLElement>(".poll-bar")?.style.getPropertyValue("--share"))).toEqual(["0.67", "0.33", "0"]);
    expect(rows.map((r) => r.hasAttribute("data-mine"))).toEqual([true, false, false]);
    expect(rows[0].querySelector("[aria-label='Your vote']")).not.toBeNull();
    expect(inputs()).toHaveLength(0);
    expect(status()).toBe("3 votes · 24 hours left");

    // Who chose it, on hover.
    act(() => {
      rows[0].dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      rows[0].dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      rows[0].dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(1000);
    });
    expect(document.body.textContent).toContain("You and maya");

    click(button("Remove vote"));
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_vote", messageId: "p1", answers: [] });
    expect(button("Vote")).toBeUndefined();
  });

  it("ended: the results for everyone, and nothing left to do", () => {
    card(poll({ ended: true, voterCount: 3, results: [{ count: 1, voterIds: ["maya"] }, { count: 2, voterIds: ["sam", "noah"] }, { count: 0, voterIds: [] }] }), { own: true });
    expect(status()).toBe("Ended · 3 votes");
    expect(container.querySelectorAll(".poll-numbers")).toHaveLength(3);
    expect(container.querySelector("[data-mine]")).toBeNull();
    expect(button("Remove vote")).toBeUndefined();
    expect(button("End poll")).toBeUndefined();
    expect(button("Vote")).toBeUndefined();
  });

  it("its author, or an admin, can end it after saying so", () => {
    card(poll(), { own: true });
    click(button("End poll"));
    expect(document.body.textContent).toContain("Voting stops now, and everyone sees the results.");
    click([...document.querySelectorAll(".ui-dialog button")].find((b) => b.textContent === "End poll"));
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_end", messageId: "p1" });
  });

  it("End poll shows for admins and authors only", () => {
    card(poll());
    expect(button("End poll")).toBeUndefined();
    act(() => useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "noah", createdAt: "", role: "admin" }] }));
    expect(button("End poll")).toBeDefined();
  });

  it("closes at its end without a reload, and asks for the results if they haven't come", () => {
    // Its end falls between the line's 30-second updates: it closes on the dot all the same.
    card(poll({ endsAt: new Date(NOW + 75_000).toISOString(), voterCount: 1 }));
    expect(status()).toBe("1 vote · 2 minutes left");
    act(() => vi.advanceTimersByTime(30_000));
    expect(status()).toBe("1 vote · 1 minute left");

    act(() => vi.advanceTimersByTime(44_900));
    expect(status()).toBe("1 vote · 1 minute left");
    act(() => vi.advanceTimersByTime(200));
    expect(status()).toBe("Ended · 1 vote");
    expect(inputs().every((i) => i.disabled)).toBe(true);
    expect(button("Vote")).toBeUndefined();
    expect(api.getPoll).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_500));
    expect(api.getPoll).toHaveBeenCalledWith("p1");
  });
});
