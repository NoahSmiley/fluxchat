// Settings, Members, for admins: making an invite or a member's password code, whose digits show
// once, and the list of codes with cancelling an unused one.
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountCode, MemberRole, MemberWithUser, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  listAccountCodes: vi.fn(),
  createInvite: vi.fn(),
  createPasswordCode: vi.fn(),
  cancelAccountCode: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { ServerMembersTab } from "@/components/settings/ServerMembersTab.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const member = (userId: string, username: string, role: MemberRole): MemberWithUser => ({
  userId, serverId: "s1", role, joinedAt: "", username, image: null, bannerCss: null,
});
const server = (role: MemberRole): ServerWithRole => ({ id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role });
const soon = () => new Date(Date.now() + 5 * 86_400_000).toISOString();
const code = (id: string, more: Partial<AccountCode> = {}): AccountCode => ({
  id, kind: "invite", note: null, username: null, createdBy: "noah", createdAt: "2026-12-20T10:00:00Z", expiresAt: soon(), usedAt: null, usedBy: null, mayCancel: true, ...more,
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((b) => b.textContent === label)!;
const rowOf = (label: string) => [...container.querySelectorAll(".settings-row")].find((r) => r.querySelector(".settings-row-label")?.textContent?.startsWith(label))!;
const click = (el: HTMLElement) => act(async () => el.click());
async function open(role: MemberRole) {
  render(<ServerMembersTab server={server(role)} />);
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listAccountCodes).mockResolvedValue([]);
  useAuthStore.setState({ user: { id: "u0", email: "", username: "noah" } });
  useChatStore.setState({ servers: [server("owner")], activeServerId: "s1", members: [member("u0", "noah", "owner"), member("u3", "jordan", "member")] });
});

describe("Members: invites", () => {
  it("a member sees none of it, and asks for none of it", async () => {
    await open("member");
    expect(container.textContent).not.toContain("Invite");
    expect(api.listAccountCodes).not.toHaveBeenCalled();
  });

  it("makes an invite and shows its digits once, then lists it", async () => {
    vi.mocked(api.createInvite).mockResolvedValue({ id: "c1", code: "482913057612", expiresAt: soon() });
    await open("owner");
    await click(button("Create invite"));
    const note = dialog()!.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, " Keaton ");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    vi.mocked(api.listAccountCodes).mockResolvedValue([code("c1", { note: "Keaton" })]);
    await act(async () => dialog()!.querySelector("form")!.requestSubmit());
    expect(api.createInvite).toHaveBeenCalledWith("s1", "Keaton");
    expect(dialog()!.textContent).toContain("4829 1305 7612");
    expect(dialog()!.textContent).toContain("Flux can't show it again.");
    await click(button("Done", dialog()!));
    expect(document.body.textContent).not.toContain("4829 1305 7612");
    expect(rowOf("Invite for Keaton").textContent).toContain("Made by noah. Works until");
  });

  it("lists used and expired codes without a way to cancel them, and cancels an unused one", async () => {
    vi.mocked(api.listAccountCodes).mockResolvedValue([
      code("c1", { note: "Keaton" }),
      code("c2", { note: "Nick", usedAt: "2026-12-22T10:00:00Z", usedBy: "nick" }),
      code("c3", { kind: "reset", username: "jordan", expiresAt: "2026-12-21T10:00:00Z" }),
      code("c4", { kind: "reset", username: "noah", createdBy: null, mayCancel: false }),
    ]);
    await open("admin");
    expect(rowOf("Invite for Nick").textContent).toContain("Used by nick on");
    expect(rowOf("Invite for Nick").querySelector("button")).toBeNull();
    expect(rowOf("Password code for jordan").textContent).toContain("Expired on");
    expect(rowOf("Password code for jordan").querySelector("button")).toBeNull();
    // One this admin couldn't have made isn't theirs to cancel.
    expect(rowOf("Password code for noah").textContent).toContain("Made on the server. Works until");
    expect(rowOf("Password code for noah").querySelector("button")).toBeNull();
    vi.mocked(api.listAccountCodes).mockResolvedValue([]);
    await click(button("Cancel code", rowOf("Invite for Keaton")));
    expect(api.cancelAccountCode).toHaveBeenCalledWith("s1", "c1");
    expect(rowOf("Invite for Keaton")).toBeUndefined();
  });

  it("makes a member's password code, saying what using it does, and lists the codes again", async () => {
    vi.mocked(api.createPasswordCode).mockResolvedValue({ id: "c9", code: "111122223333", expiresAt: soon() });
    await open("owner");
    await click(button("Reset password", rowOf("jordan")));
    expect(dialog()!.textContent).toContain("messages none of their computers still has are lost");
    expect(api.createPasswordCode).not.toHaveBeenCalled();
    await act(async () => dialog()!.querySelector("form")!.requestSubmit());
    expect(api.createPasswordCode).toHaveBeenCalledWith("s1", "u3");
    expect(dialog()!.textContent).toContain("1111 2222 3333");
    expect(dialog()!.textContent).toContain("whoever has it can sign in as them");
    expect(api.listAccountCodes).toHaveBeenCalledTimes(2);
  });

  it("says why when the server refuses", async () => {
    vi.mocked(api.createInvite).mockRejectedValue(new Error("There are too many unused invites. Cancel some first."));
    await open("owner");
    await click(button("Create invite"));
    await act(async () => dialog()!.querySelector("form")!.requestSubmit());
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("There are too many unused invites. Cancel some first.");
  });
});
