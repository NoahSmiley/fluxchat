import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Attachment } from "@/types/shared.js";

// The composer itself is beside the point: it shows what it is given above the field.
vi.mock("@/components/chat/Composer.js", () => ({ Composer: ({ top }: { top?: ReactNode }) => <>{top}</> }));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn(), getStatus: () => "open", onStatus: () => () => {} } }));

import { useChatStore } from "@/stores/chat/index.js";
import { MessageInput } from "@/components/chat/MessageInput.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const initial = useChatStore.getState();
afterEach(() => useChatStore.setState(initial, true));

const photo = (id: string, contentType: string, width: number, height: number) =>
  ({ id, messageId: null, filename: `${id}.jpg`, contentType, size: 3_000_000, width, height }) as unknown as Attachment;

describe("a photo attached to the next message", () => {
  it("shows a copy scaled to its chip, the file itself as the fallback", () => {
    useChatStore.setState({ activeChannelId: "c1", pendingAttachments: [photo("p1", "image/jpeg", 4032, 3024)] });
    render(<MessageInput />);
    const img = container.querySelector("img.upload-chip-thumb")!;
    expect(img.getAttribute("src")).toMatch(/\/files\/p1\/p1\.jpg$/);
    // 36 px tall at 4:3 covers 48 px of width; the browser takes the copy its pixel ratio needs.
    expect(img.getAttribute("sizes")).toBe("48px");
    expect(img.getAttribute("srcset")).toContain("p1.jpg?w=64 64w");
    expect(img.getAttribute("srcset")).toContain("p1.jpg?w=160 160w");
  });

  it("a GIF comes whole", () => {
    useChatStore.setState({ activeChannelId: "c1", pendingAttachments: [photo("g1", "image/gif", 480, 270)] });
    render(<MessageInput />);
    const img = container.querySelector("img.upload-chip-thumb")!;
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });
});
