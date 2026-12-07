import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { MemberRole, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  updateServer: vi.fn(),
  getThreads: vi.fn(async () => ({ items: [], hasMore: false, cursor: null })),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { ServerOverviewTab } from "@/components/settings/ServerOverviewTab.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const server = (role: MemberRole, threadCleanup?: boolean): ServerWithRole => ({
  id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role, ...(threadCleanup !== undefined && { threadCleanup }),
});
const INITIAL = useChatStore.getState();
const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
const label = () => container.querySelector(`label[for="${toggle().id}"]`)?.textContent;

/** The overview as the settings sheet shows it: the server as the store has it. */
function Overview() {
  const current = useChatStore((s) => s.servers.find((sv) => sv.id === "s1"))!;
  return <ServerOverviewTab server={current} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u0", email: "noah@test.com", username: "noah" } });
});

describe("Clean up old threads automatically", () => {
  it("is on unless an admin turned it off, and admins turn it off and on", async () => {
    useChatStore.setState({ servers: [server("owner")] });
    vi.mocked(api.updateServer).mockImplementation(async (_id, update) => ({ ...server("owner"), ...update }));
    render(<Overview />);
    expect(label()).toBe("Clean up old threads automatically");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(toggle().disabled).toBe(false);

    await act(async () => toggle().click());
    expect(api.updateServer).toHaveBeenCalledWith("s1", { threadCleanup: false });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(useChatStore.getState().servers[0].threadCleanup).toBe(false);
  });

  it("goes back as it was, and says so, when the server refuses", async () => {
    useChatStore.setState({ servers: [server("admin", true)] });
    vi.mocked(api.updateServer).mockRejectedValue(new Error("Insufficient permissions"));
    render(<Overview />);
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't change cleaning up threads. Try again.");
  });

  it("is shown to members, who can't change it", () => {
    useChatStore.setState({ servers: [server("member", false)] });
    render(<Overview />);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(toggle().disabled).toBe(true);
  });
});
