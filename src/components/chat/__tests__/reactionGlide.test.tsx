import { describe, expect, it, vi } from "vitest";
import { act } from "react";

// The chips' motion, as installed on a row: whether its chips were there already when it was.
const installs = vi.hoisted(() => [] as { id: string | undefined; chipsAlready: boolean; settle: number | undefined }[]);
vi.mock("@/lib/glideFlow.js", () => ({
  glideFlow: (root: HTMLElement, options?: { settle?: number }) => {
    installs.push({ id: root.dataset.messageId, chipsAlready: !!root.querySelector(".msg-reactions"), settle: options?.settle });
    return () => {};
  },
}));

import type { ReactionGroup } from "@/stores/chat/types.js";
import { MessageRow } from "../MessageRow.js";
import { renderMessage } from "../renderMessage.js";
import { root, render, setupRender } from "@/test/render.js";

setupRender();

const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["tim"]), selfUsername: "noah" };
const row = (id: string, reactions: ReactionGroup[]) => (
  <MessageRow
    message={{ id, content: "hi", createdAt: "2026-12-07T10:00:00Z" } as never}
    body={renderMessage("hi", ctx)}
    head
    authorName="tim"
    authorImage={null}
    replyAuthorImage={null}
    mentionsMe={false}
    own={false}
    active={false}
    focusTarget={false}
    toolbar={undefined}
    reactions={reactions}
    nameOf={(userId) => userId}
    onToggleReaction={() => {}}
    onHover={() => {}}
    onContextMenu={() => {}}
    onKeyDown={() => {}}
  />
);
const thumbs: ReactionGroup[] = [{ emoji: "👍", userIds: ["tim"] } as ReactionGroup];

describe("the reaction chips' motion", () => {
  it("watches no row without chips", () => {
    installs.length = 0;
    render(<>{row("a", [])}{row("b", [])}</>);
    expect(installs).toEqual([]);
  });

  it("watches a row from its first chip, which comes a commit later so it rises in", () => {
    installs.length = 0;
    render(row("c", []));
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 10_000);
    act(() => root.render(row("c", thumbs)));
    vi.restoreAllMocks();
    expect(installs).toEqual([{ id: "c", chipsAlready: false, settle: 0 }]);
    expect(document.querySelector("[data-message-id='c'] .msg-reactions")).not.toBeNull();
  });

  it("lets chips that come with the row, or just after it, land as they are", () => {
    installs.length = 0;
    render(row("d", thumbs));
    expect(installs).toHaveLength(1);
    expect(installs[0].settle).toBeGreaterThan(1000);
  });
});
