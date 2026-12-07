import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

const net = vi.hoisted(() => ({ up: true }));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => net.up), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}) },
}));

import { gateway } from "@/lib/ws.js";
import { CreatePollDialog } from "@/components/chat/polls/CreatePollDialog.js";
import { render, setupRender } from "@/test/render.js";

setupRender();

/** Sets a controlled field's value as typing does. */
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const question = () => document.querySelector<HTMLInputElement>("input[placeholder='What do you want to ask?']")!;
const answer = (n: number) => document.querySelector<HTMLInputElement>(`input[aria-label='Answer ${n}']`)!;
const answers = () => [...document.querySelectorAll<HTMLInputElement>(".poll-form-answer input")];
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
const post = () => button("Post") as HTMLButtonElement;
const errorText = () => document.querySelector(".dialog-error")?.textContent ?? null;
const click = (el: Element | undefined) => act(() => (el as HTMLElement).click());

let onClose: ReturnType<typeof vi.fn<() => void>>;
function dialog() {
  onClose = vi.fn<() => void>();
  render(<CreatePollDialog open channelId="ch1" onClose={onClose} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  net.up = true;
});

describe("CreatePollDialog", () => {
  it("starts with a question and two answers, and Post waits for them", () => {
    dialog();
    expect(answers()).toHaveLength(2);
    expect(button("Remove answer 1")).toBeUndefined();
    expect(post().disabled).toBe(true);
    type(question(), "Movie night?");
    type(answer(1), "Friday");
    expect(post().disabled).toBe(true);
    type(answer(2), "  ");
    expect(post().disabled).toBe(true);
    type(answer(2), "Saturday");
    expect(post().disabled).toBe(false);
    expect(errorText()).toBeNull();
  });

  it("adds answers up to ten, each from the third with a remove button", () => {
    dialog();
    for (let i = 0; i < 8; i++) click(button("Add answer"));
    expect(answers()).toHaveLength(10);
    expect(button("Add answer")).toBeUndefined();
    expect(button("Remove answer 2")).toBeUndefined();
    expect(button("Remove answer 3")).toBeDefined();
    type(answer(4), "keep");
    click(button("Remove answer 3"));
    expect(answers()).toHaveLength(9);
    expect(answer(3).value).toBe("keep");
    expect(button("Add answer")).toBeDefined();
  });

  it("refuses an answer given twice, in any case, and says why", () => {
    dialog();
    type(question(), "Movie night?");
    type(answer(1), "Friday");
    type(answer(2), " friday");
    expect(post().disabled).toBe(true);
    expect(errorText()).toBe("Each answer can be given only once.");
    expect(answer(2).getAttribute("aria-invalid")).toBe("true");
    expect(answer(1).getAttribute("aria-invalid")).toBeNull();
    type(answer(2), "Saturday");
    expect(errorText()).toBeNull();
  });

  it("keeps questions and answers within what the server takes", () => {
    dialog();
    expect(question().maxLength).toBe(300);
    expect(answer(1).maxLength).toBe(55);
  });

  it("posts the trimmed poll, leaving empty answers out, with its choice and duration", () => {
    dialog();
    type(question(), "  Movie night?  ");
    type(answer(1), " Friday ");
    click(button("Add answer"));
    type(answer(3), "Sunday");
    type(answer(2), "");
    click(document.querySelector("[role='switch']")!);
    click(post());
    expect(gateway.send).toHaveBeenCalledWith({
      type: "send_message",
      channelId: "ch1",
      content: "Movie night?",
      poll: { question: "Movie night?", answers: ["Friday", "Sunday"], multi: true, durationHours: 24 },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("stays open, saying so, when the gateway is down", () => {
    net.up = false;
    dialog();
    type(question(), "Movie night?");
    type(answer(1), "Friday");
    type(answer(2), "Saturday");
    click(post());
    expect(onClose).not.toHaveBeenCalled();
    expect(errorText()).toBe("Reconnecting. Post again in a moment.");
  });
});
