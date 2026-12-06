import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import type { Channel } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  updateChannel: vi.fn(),
}));

import { ChannelSettingsModal, DeleteChannelDialog } from "@/components/modals/ChannelSettingsModal.js";
import { render, setupRender } from "@/test/render.js";

setupRender();

const general = { id: "c1", serverId: "s1", name: "general", type: "text" } as Channel;

/** Types into a React-controlled input. */
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent === label)!;

describe("ChannelSettingsModal", () => {
  it("enables Save only once the name has changed", () => {
    render(<ChannelSettingsModal channel={general} serverId="s1" onClose={() => {}} />);
    const name = document.body.querySelector<HTMLInputElement>(".ui-dialog input")!;
    expect(button("Save").disabled).toBe(true);

    type(name, "general-chat");
    expect(button("Save").disabled).toBe(false);

    type(name, "general");
    expect(button("Save").disabled).toBe(true);
  });

  it("labels its field in sentence case, not the uppercase section style", () => {
    render(<ChannelSettingsModal channel={general} serverId="s1" onClose={() => {}} />);
    const label = document.body.querySelector(".dialog-field-label")!;
    expect(label.textContent).toBe("Name");
    expect(label.classList.contains("type-2xs")).toBe(false);
  });
});

describe("DeleteChannelDialog", () => {
  it("asks for the name without showing it as the answer", () => {
    render(<DeleteChannelDialog channel={general} serverId="s1" onCancel={() => {}} onDeleted={() => {}} />);
    const input = document.body.querySelector<HTMLInputElement>(".ui-dialog input")!;
    expect(input.placeholder).toBe("Type the name");
    expect(button("Delete channel").disabled).toBe(true);
    type(input, "general");
    expect(button("Delete channel").disabled).toBe(false);
  });
});
