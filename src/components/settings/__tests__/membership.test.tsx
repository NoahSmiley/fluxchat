import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { MemberRole, MemberWithUser, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  removeMember: vi.fn(async () => undefined),
  leaveServer: vi.fn(async () => undefined),
  listAccountCodes: vi.fn(async () => []),
  getDMChannels: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/store.js";
import { useUIStore } from "@/stores/ui.js";
import { ServerMembersTab } from "@/components/settings/ServerMembersTab.js";
import { ServerOverviewTab } from "@/components/settings/ServerOverviewTab.js";
import { container, render, root, setupRender } from "@/test/render.js";

setupRender();

const member = (userId: string, username: string, role: MemberRole): MemberWithUser => ({
  userId, serverId: "s1", role, joinedAt: "", username, image: null, bannerCss: null,
});
const MEMBERS = [member("u0", "noah", "owner"), member("u1", "tim", "admin"), member("u2", "maya", "admin"), member("u3", "jordan", "member")];
const server = (role: MemberRole): ServerWithRole => ({ id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role });

/** The row actions on each member's row, by name. */
function actions() {
  return Object.fromEntries([...container.querySelectorAll(".member-row")].map((row) => [
    row.querySelector(".settings-row-label")!.firstChild!.textContent,
    [...row.querySelectorAll(".member-row-end button")].map((b) => b.textContent),
  ]));
}
const rowOf = (name: string) => [...container.querySelectorAll(".member-row")]
  .find((row) => row.querySelector(".settings-row-label")!.firstChild!.textContent === name)!;
const rowButton = (name: string, label: string) => [...rowOf(name).querySelectorAll("button")].find((b) => b.textContent === label)!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (label: string) => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === label)!;

const INITIAL = useChatStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useDMStore.setState({ showingDMs: false });
  useChatStore.setState({ servers: [server("owner")], activeServerId: "s1", members: MEMBERS });
});

describe("Members: removing someone", () => {
  it("lets the owner remove anyone else, and an admin only members", () => {
    useAuthStore.setState({ user: { id: "u0", email: "", username: "noah" } });
    render(<ServerMembersTab server={server("owner")} />);
    // Nicknames go by removal's rules, and everyone has their own.
    expect(actions()).toEqual({
      noah: ["Nickname"],
      tim: ["Nickname", "Reset password", "Demote", "Remove"],
      maya: ["Nickname", "Reset password", "Demote", "Remove"],
      jordan: ["Nickname", "Reset password", "Promote", "Remove"],
    });

    act(() => root.unmount());
    container.remove();
    useAuthStore.setState({ user: { id: "u1", email: "", username: "tim" } });
    render(<ServerMembersTab server={server("admin")} />);
    expect(actions()).toEqual({ noah: [], tim: ["Nickname"], maya: ["Demote"], jordan: ["Nickname", "Reset password", "Promote", "Remove"] });
  });

  it("offers a member nothing to do to anyone but their own nickname", () => {
    useAuthStore.setState({ user: { id: "u3", email: "", username: "jordan" } });
    render(<ServerMembersTab server={server("member")} />);
    expect(actions()).toEqual({ noah: [], tim: [], maya: [], jordan: ["Nickname"] });
  });

  it("asks first, says how they could come back, and removes them on Remove", async () => {
    useAuthStore.setState({ user: { id: "u0", email: "", username: "noah" } });
    render(<ServerMembersTab server={server("owner")} />);
    act(() => rowButton("jordan", "Remove").click());
    expect(api.removeMember).not.toHaveBeenCalled();
    expect(dialog()?.querySelector(".ui-dialog-title")?.textContent).toBe("Remove jordan");
    expect(dialog()?.textContent).toContain("They can only come back with a new invite, as a new account.");

    await act(async () => dialogButton("Remove").click());
    expect(api.removeMember).toHaveBeenCalledWith("s1", "u3");
  });

  it("says why when the server refuses", async () => {
    vi.mocked(api.removeMember).mockRejectedValueOnce(new Error("Only the owner can remove an admin"));
    useAuthStore.setState({ user: { id: "u0", email: "", username: "noah" } });
    render(<ServerMembersTab server={server("owner")} />);
    act(() => rowButton("tim", "Remove").click());
    await act(async () => dialogButton("Remove").click());
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("Only the owner can remove an admin");
  });
});

describe("Overview: leaving", () => {
  it("says plainly how to come back", () => {
    useAuthStore.setState({ user: { id: "u3", email: "", username: "jordan" } });
    render(<ServerOverviewTab server={server("member")} />);
    expect(container.textContent).toContain("You can only come back with a new invite, as a new account.");
  });

  it("drops the server and lands in your direct messages", async () => {
    useAuthStore.setState({ user: { id: "u3", email: "", username: "jordan" } });
    useUIStore.setState({ settingsOpen: true });
    render(<ServerOverviewTab server={server("member")} />);
    const leave = [...container.querySelectorAll("button")].find((b) => b.textContent === "Leave server")!;
    await act(async () => leave.click());

    expect(api.leaveServer).toHaveBeenCalledWith("s1");
    expect(useChatStore.getState()).toMatchObject({ servers: [], activeServerId: null, members: [] });
    expect(useDMStore.getState().showingDMs).toBe(true);
    expect(useUIStore.getState().settingsOpen).toBe(false);
  });
});
