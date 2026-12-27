import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { MemberRole, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  updateServer: vi.fn(),
  getVoiceServers: vi.fn(),
  getThreads: vi.fn(async () => ({ items: [], hasMore: false, cursor: null })),
}));
const handlers = vi.hoisted(() => [] as ((event: object) => void)[]);
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    send: vi.fn(() => true), on: vi.fn((h: (event: object) => void) => { handlers.push(h); return () => {}; }),
    onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {},
  },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { ServerOverviewTab } from "@/components/settings/ServerOverviewTab.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const BOTH = [{ id: "noah", name: "Noah's", up: true }, { id: "trevor", name: "Trevor's", up: true }];
const server = (role: MemberRole, voiceServer?: string | null): ServerWithRole => ({
  id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role, ...(voiceServer !== undefined && { voiceServer }),
});
const INITIAL = useChatStore.getState();
const select = () => container.querySelector<HTMLElement>('[role="combobox"][aria-label="Voice server"]');

function Overview() {
  const current = useChatStore((s) => s.servers.find((sv) => sv.id === "s1"))!;
  return <ServerOverviewTab server={current} />;
}

async function show(current: ServerWithRole) {
  useChatStore.setState({ servers: [current] });
  render(<Overview />);
  await act(async () => {});
}

async function pick(name: string) {
  await act(async () => select()!.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes(name))!;
  await act(async () => option.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u0", email: "noah@test.com", username: "noah" } });
  vi.mocked(api.getVoiceServers).mockResolvedValue(BOTH);
});

describe("The community's voice server", () => {
  it("is the first until an admin chooses another", async () => {
    vi.mocked(api.updateServer).mockImplementation(async (_id, update) => ({ ...server("admin"), ...update }));
    await show(server("admin", null));
    expect(select()?.textContent).toContain("Noah's");
    await pick("Trevor's");
    expect(api.updateServer).toHaveBeenCalledWith("s1", { voiceServer: "trevor" });
    expect(select()?.textContent).toContain("Trevor's");
  });

  it("follows another admin's choice", async () => {
    await show(server("admin", null));
    act(() => handlers.forEach((h) => h({ type: "server_updated", serverId: "s1", name: "flux", threadCleanup: true, voiceServer: "trevor" })));
    expect(select()?.textContent).toContain("Trevor's");
  });

  it("goes back as it was, and says so, when the server refuses", async () => {
    vi.mocked(api.updateServer).mockRejectedValue(new Error("Insufficient permissions"));
    await show(server("admin", "noah"));
    await pick("Trevor's");
    expect(select()?.textContent).toContain("Noah's");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't change the voice server. Try again.");
  });

  it("is shown to members, who can't change it", async () => {
    await show(server("member", "trevor"));
    expect(select()).toBeNull();
    expect(container.textContent).toContain("Now Trevor's.");
  });

  it("isn't there with only one", async () => {
    vi.mocked(api.getVoiceServers).mockResolvedValue([BOTH[0]]);
    await show(server("admin"));
    expect(container.textContent).not.toContain("Voice server");
  });
});
