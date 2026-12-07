import { describe as group, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { AuditAction, AuditEntry, AuditLogPage, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getAuditLog: vi.fn(),
}));

import * as api from "@/lib/api/index.js";
import { AuditLogTab } from "@/components/settings/audit/AuditLogTab.js";
import { container, render, root, setupRender } from "@/test/render.js";

setupRender();

const NOAH = { id: "u0", username: "noah", image: null };
const MAYA = { id: "u2", username: "maya", image: "http://127.0.0.1:5131/api/profile-images/m.png" };

let nextId = 1;
function entry(action: AuditAction | string, target: [string, string | null], details: Record<string, unknown> = {}, extra: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: nextId++, action: action as AuditAction, targetType: target[0], targetId: "t1", targetName: target[1], details,
    createdAt: "2026-12-07T10:15:00Z", actor: NOAH, ...extra,
  };
}

const server: ServerWithRole = { id: "s1", name: "flux", ownerId: "u0", createdAt: "", role: "owner" };
const page = (items: AuditEntry[], more: Partial<AuditLogPage> = {}): AuditLogPage => ({
  items, cursor: items[items.length - 1]?.id ?? null, hasMore: false, actors: [NOAH, MAYA], retentionDays: 90, ...more,
});

const rows = () => [...container.querySelectorAll(".audit-row")].map((row) => row.querySelector(".audit-sentence")?.textContent);
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;

async function choose(select: string, option: string) {
  await act(async () => container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${select}"]`)!.click());
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((o) => o.querySelector(".ui-select-option-label")?.textContent === option)!;
  await act(async () => item.click());
}

group("Settings, Audit log", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Local times, so "today" is today wherever the tests run.
    vi.setSystemTime(new Date(2026, 11, 7, 15, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists who did what to what, newest first, with the time today and the date before", async () => {
    const today = new Date(2026, 11, 7, 10, 15).toISOString();
    const earlier = new Date(2026, 10, 30, 9, 0).toISOString();
    vi.mocked(api.getAuditLog).mockResolvedValueOnce(page([
      entry("member_role_update", ["member", "tim"], { from: "member", to: "admin" }, { createdAt: today }),
      entry("channel_delete", ["channel", "old-server"], {}, { actor: MAYA, createdAt: earlier }),
    ]));
    await act(async () => render(<AuditLogTab server={server} />));

    expect(api.getAuditLog).toHaveBeenCalledWith("s1", { actions: [], actorId: undefined, cursor: undefined });
    expect(rows()).toEqual(["noah made tim an admin", "maya deleted the channel old-server"]);
    const times = [...container.querySelectorAll("time")];
    expect(times.map((t) => t.dateTime)).toEqual([today, earlier]);
    expect(times[0].textContent).toMatch(/10:15/);
    expect(times[1].textContent).toBe("Nov 30");
    expect(container.querySelectorAll(".audit-row .audit-name")[1].textContent).toBe("tim");
    expect(container.textContent).toContain("Entries are kept for 90 days.");
  });

  it("narrows to an action, a group of them, and who acted", async () => {
    vi.mocked(api.getAuditLog).mockResolvedValue(page([entry("message_delete", ["message", "tim"], { channel: "general" })]));
    await act(async () => render(<AuditLogTab server={server} />));

    await choose("Action", "Deleted messages");
    expect(api.getAuditLog).toHaveBeenLastCalledWith("s1", { actions: ["message_delete"], actorId: undefined, cursor: undefined });
    await choose("Action", "Channels");
    expect(vi.mocked(api.getAuditLog).mock.lastCall?.[1]?.actions).toEqual(["channel_create", "channel_update", "channel_delete", "channel_reorder"]);
    await choose("Who", "maya");
    expect(api.getAuditLog).toHaveBeenLastCalledWith("s1", expect.objectContaining({ actorId: "u2" }));
  });

  it("loads older entries at the end", async () => {
    const first = Array.from({ length: 50 }, () => entry("channel_reorder", ["channels", null]));
    vi.mocked(api.getAuditLog)
      .mockResolvedValueOnce(page(first, { hasMore: true }))
      .mockResolvedValueOnce(page([entry("emoji_create", ["emoji", "party"])]));
    await act(async () => render(<AuditLogTab server={server} />));
    expect(rows()).toHaveLength(50);

    await act(async () => button("Load more").click());
    expect(api.getAuditLog).toHaveBeenLastCalledWith("s1", expect.objectContaining({ cursor: first[49].id }));
    expect(rows()).toHaveLength(51);
    expect(rows()[50]).toBe("noah added the emoji :party:");
    expect(button("Load more")).toBeUndefined();
  });

  it("says once when there is nothing, and whether the filters are why", async () => {
    vi.mocked(api.getAuditLog).mockResolvedValue(page([]));
    await act(async () => render(<AuditLogTab server={server} />));
    expect(container.querySelector(".audit-empty")?.textContent).toBe("Nothing has been recorded yet.");

    await choose("Action", "Soundboard");
    expect(container.querySelectorAll(".audit-empty")).toHaveLength(1);
    expect(container.querySelector(".audit-empty")?.textContent).toBe("Nothing matches these filters.");
  });

  it("is listed for the owner and admins only", async () => {
    const { useChatStore } = await import("@/stores/chat/index.js");
    const { useUIStore } = await import("@/stores/ui.js");
    const { SettingsModal } = await import("@/components/SettingsModal.js");
    const navLabels = () => [...document.querySelectorAll(".settings-nav-item")].map((item) => item.textContent);
    useUIStore.setState({ settingsOpen: true });
    for (const [role, listed] of [["owner", true], ["admin", true], ["member", false]] as const) {
      useChatStore.setState({ servers: [{ ...server, role }], activeServerId: "s1" });
      await act(async () => render(<SettingsModal />));
      expect(navLabels().includes("Audit log"), role).toBe(listed);
      act(() => root.unmount());
      container.remove();
    }
    render(<div />);
  });

  it("offers Retry when the log can't load", async () => {
    vi.mocked(api.getAuditLog)
      .mockRejectedValueOnce(new Error("Insufficient permissions"))
      .mockResolvedValueOnce(page([entry("channel_reorder", ["channels", null])]));
    await act(async () => render(<AuditLogTab server={server} />));
    expect(container.textContent).toContain("Couldn’t load the audit log.");

    await act(async () => button("Retry").click());
    expect(rows()).toEqual(["noah reordered the channels"]);
  });
});
