import { describe, it, expect, vi } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({
  gateway: { getStatus: () => "open", onStatus: () => () => {}, send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}) },
}));

import { Composer } from "@/components/chat/Composer.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const menuItems = () => [...document.querySelectorAll("[role='menuitem']")].map((item) => item.textContent);

describe("the composer's +", () => {
  it("in a channel: a menu with Upload a file and Create poll", () => {
    const onCreatePoll = vi.fn();
    render(<Composer draftKey="ch1" placeholder="Message general" onSend={() => true} onAttach={() => {}} onCreatePoll={onCreatePoll} memberNames={new Set()} />);
    const plus = container.querySelector<HTMLButtonElement>(".composer-attach")!;
    expect(plus.getAttribute("aria-label")).toBe("Upload a file or create a poll");
    expect(plus.getAttribute("aria-haspopup")).toBe("menu");

    act(() => plus.click());
    expect(menuItems()).toEqual(["Upload a file", "Create poll"]);
    const pick = container.querySelector<HTMLInputElement>("input[type='file']")!;
    const opened = vi.spyOn(pick, "click").mockImplementation(() => {});
    act(() => [...document.querySelectorAll<HTMLElement>("[role='menuitem']")][0].click());
    expect(opened).toHaveBeenCalled();

    act(() => plus.click());
    act(() => [...document.querySelectorAll<HTMLElement>("[role='menuitem']")][1].click());
    expect(onCreatePoll).toHaveBeenCalled();
  });

  it("without polls (anywhere else) it stays the attach button", () => {
    render(<Composer draftKey="ch1" placeholder="Message" onSend={() => true} onAttach={() => {}} memberNames={new Set()} />);
    const attach = container.querySelector<HTMLButtonElement>(".composer-attach")!;
    expect(attach.getAttribute("aria-label")).toBe("Attach files");
    expect(attach.hasAttribute("aria-haspopup")).toBe(false);
  });
});
