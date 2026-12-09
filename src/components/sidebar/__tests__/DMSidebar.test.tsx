// Your notes to yourself in the DM list (docs/E2EE.md, "Notes to yourself"): always first, your
// name with a quiet "You", opening the conversation (made the first time); everyone else after,
// by name. And on your own profile card, Message yourself beside Edit profile.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  createDM: vi.fn(),
  getDMMessages: vi.fn(async () => ({ items: [], hasMore: false, cursor: null })),
}));

import type { DMChannel, MemberWithUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { DMSidebar } from "../DMSidebar.js";
import { UserCard } from "../MemberList.js";

setupRender();

const dm = (id: string, other: string): DMChannel => ({ id, otherUser: { id: other, username: other, image: null }, createdAt: "2026-01-01" });
/** The list's rows as they read: each name, and "You" after yours. */
const rows = () => [...container.querySelectorAll(".dm-row")].map((row) =>
  [row.querySelector(".dm-row-name")?.textContent, row.querySelector(".dm-row-you")?.textContent].filter(Boolean).join(" "));
const initial = useDMStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  useDMStore.setState(initial, true);
  useAuthStore.setState({ user: { id: "noah", email: "noah@example.com", username: "noah" } });
});

describe("the DM list", () => {
  it("starts with your notes, before anyone else's conversation, even before you made them", async () => {
    useDMStore.setState({ dmChannels: [dm("dm-z", "zoe"), dm("dm-a", "abe")] });
    render(<DMSidebar />);
    expect(rows()).toEqual(["noah You", "abe", "zoe"]);
    expect(container.querySelector(".dm-row[data-notes] button")?.getAttribute("aria-label")).toBe("noah, notes to yourself");

    // The first time, opening them makes them.
    vi.mocked(api.createDM).mockResolvedValue(dm("dm-n", "noah"));
    await act(async () => container.querySelector<HTMLButtonElement>(".dm-row[data-notes] button")!.click());
    expect(api.createDM).toHaveBeenCalledWith("noah");
    expect(useDMStore.getState().activeDMChannelId).toBe("dm-n");
    // Listed once, still first, as the open conversation.
    expect(rows()).toEqual(["noah You", "abe", "zoe"]);
    expect(container.querySelector(".dm-row[data-notes]")?.hasAttribute("data-active")).toBe(true);
  });

  it("opens the notes there are without making another", async () => {
    useDMStore.setState({ dmChannels: [dm("dm-n", "noah"), dm("dm-b", "bob")] });
    render(<DMSidebar />);
    expect(container.querySelector(".sidebar-empty")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".dm-row[data-notes] button")!.click());
    expect(api.createDM).not.toHaveBeenCalled();
    expect(useDMStore.getState().activeDMChannelId).toBe("dm-n");
  });

  it("still says there are no conversations when your notes are all there is", () => {
    useDMStore.setState({ dmChannels: [dm("dm-n", "noah")] });
    render(<DMSidebar />);
    expect(rows()).toEqual(["noah You"]);
    expect(container.querySelector(".sidebar-empty")?.textContent).toMatch(/No conversations yet/);
  });
});

describe("your profile card", () => {
  const me = { userId: "noah", serverId: "s", role: "member", joinedAt: "2026-01-01", username: "noah", image: null } as unknown as MemberWithUser;

  it("offers Message yourself beside Edit profile; someone else's offers Message", () => {
    const onDM = vi.fn();
    const onEditProfile = vi.fn();
    render(<UserCard member={me} isOnline onDM={onDM} onEditProfile={onEditProfile} isSelf />);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".user-card-actions button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Message yourself", "Edit profile"]);
    act(() => buttons[0].click());
    expect(onDM).toHaveBeenCalledOnce();
    expect(onEditProfile).not.toHaveBeenCalled();

    render(<UserCard member={{ ...me, userId: "bob", username: "bob" } as MemberWithUser} isOnline onDM={onDM} isSelf={false} />);
    expect([...container.querySelectorAll(".user-card-actions button")].map((b) => b.textContent)).toEqual(["Message"]);
  });
});
