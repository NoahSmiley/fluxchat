import { describe, it, expect, vi } from "vitest";
import { act } from "react";

/** The gateway as the composer sees it: a status it can be told about. */
const net = vi.hoisted(() => ({ status: "open", handlers: new Set<() => void>() }));
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    getStatus: () => net.status,
    onStatus: (handler: () => void) => {
      net.handlers.add(handler);
      return () => net.handlers.delete(handler);
    },
    send: vi.fn(() => net.status === "open"),
    on: vi.fn(() => () => {}),
    onConnect: vi.fn(() => () => {}),
  },
}));

import { Composer } from "@/components/chat/Composer.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

function setStatus(status: string) {
  act(() => {
    net.status = status;
    for (const handler of net.handlers) handler();
  });
}

function type(field: HTMLElement, text: string) {
  act(() => {
    field.textContent = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(field: HTMLElement) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

describe("Composer", () => {
  it("says it is reconnecting while the gateway is down, in place of the status line", () => {
    render(<Composer draftKey="ch1" placeholder="Message general" onSend={() => true} memberNames={new Set()} status={<span>maya is typing</span>} />);
    const status = container.querySelector(".composer-status")!;
    expect(status.textContent).toBe("maya is typing");

    setStatus("down");
    expect(status.textContent).toBe("Reconnecting…");

    setStatus("open");
    expect(status.textContent).toBe("maya is typing");
  });

  it("keeps the draft when the message didn't go out, and clears it once one does", async () => {
    const onSend = vi.fn(() => net.status === "open");
    render(<Composer draftKey="ch2" placeholder="Message general" onSend={onSend} memberNames={new Set()} />);
    const field = container.querySelector<HTMLElement>(".composer-field")!;

    setStatus("down");
    type(field, "is anyone getting this?");
    await pressEnter(field);
    expect(onSend).toHaveBeenCalledWith("is anyone getting this?");
    expect(field.textContent).toBe("is anyone getting this?");

    setStatus("open");
    await pressEnter(field);
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(field.textContent).toBe("");
  });
});
