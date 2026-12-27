import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { MemberRole, ServerWithRole } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  updateServer: vi.fn(),
  getVoiceServers: vi.fn(),
  getMusicServers: vi.fn(),
  getFileServers: vi.fn(),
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
const JOBS = [["voiceServer", "Voice server", "voice server"], ["musicServer", "Music server", "music server"],
  ["fileServer", "Image and file server", "image and file server"]] as const;
const INITIAL = useChatStore.getState();

function Overview() {
  const current = useChatStore((s) => s.servers.find((sv) => sv.id === "s1"))!;
  return <ServerOverviewTab server={current} />;
}

async function show(current: ServerWithRole) {
  useChatStore.setState({ servers: [current] });
  render(<Overview />);
  await act(async () => {});
}


beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u0", email: "noah@test.com", username: "noah" } });
  vi.mocked(api.getVoiceServers).mockResolvedValue(BOTH);
  vi.mocked(api.getMusicServers).mockResolvedValue(BOTH);
  vi.mocked(api.getFileServers).mockResolvedValue(BOTH);
});

describe("The live copies", () => {
  const copyOf = (standing: "current" | "catchingUp" | "otherVersion" | "away", filesToCome = 0) =>
    vi.mocked(api.getFileServers).mockResolvedValue([BOTH[0], { ...BOTH[1], copy: { standing, filesToCome } }]);
  const server = (role: MemberRole): ServerWithRole => ({ id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role });

  it.each([
    ["current", 0, "Has every message, account and setting."],
    ["current", 1, "Has every message, account and setting. 1 file isn't copied yet."],
    ["current", 12, "Has every message, account and setting. 12 files aren't copied yet."],
    ["catchingUp", 3, "Catching up."],
    ["otherVersion", 0, "Stopped: its database differs from the one on Noah's. Both must run the same version of Flux."],
    ["away", 0, "Not answering right now, so it's missing what is new."],
  ] as const)("say how they stand: %s, %i files to come", async (standing, files, words) => {
    copyOf(standing, files);
    await show(server("admin"));
    const row = [...container.querySelectorAll(".settings-row")].find((r) => r.textContent?.startsWith("Copy on Trevor's"));
    expect(row?.textContent).toBe(`Copy on Trevor's${words}`);
  });

  it("are the admins' business only", async () => {
    copyOf("current");
    await show(server("member"));
    expect(container.textContent).not.toContain("Copy on");
  });
});

describe.each(JOBS)("The community's %s", (job, label, words) => {
  const server = (role: MemberRole, choice?: string | null): ServerWithRole => ({
    id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-12-01", role, ...(choice !== undefined && { [job]: choice }),
  });
  const select = () => container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`);
  async function pick(name: string) {
    await act(async () => select()!.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes(name))!;
    await act(async () => option.click());
  }

  it("is the first until an admin chooses another", async () => {
    vi.mocked(api.updateServer).mockImplementation(async (_id, update) => ({ ...server("admin"), ...update }));
    await show(server("admin", null));
    expect(select()?.textContent).toContain("Noah's");
    await pick("Trevor's");
    expect(api.updateServer).toHaveBeenCalledWith("s1", { [job]: "trevor" });
    expect(select()?.textContent).toContain("Trevor's");
  });

  it("follows another admin's choice", async () => {
    await show(server("admin", null));
    act(() => handlers.forEach((h) => h({ type: "server_updated", serverId: "s1", name: "flux", threadCleanup: true, [job]: "trevor" })));
    expect(select()?.textContent).toContain("Trevor's");
  });

  it("goes back as it was, and says so, when the server refuses", async () => {
    vi.mocked(api.updateServer).mockRejectedValue(new Error("Insufficient permissions"));
    await show(server("admin", "noah"));
    await pick("Trevor's");
    expect(select()?.textContent).toContain("Noah's");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(`Couldn't change the ${words}. Try again.`);
  });

  it("is shown to members, who can't change it", async () => {
    await show(server("member", "trevor"));
    expect(select()).toBeNull();
    expect(container.textContent).toContain("Now Trevor's.");
  });

  it("isn't there with only one", async () => {
    const list = { voiceServer: api.getVoiceServers, musicServer: api.getMusicServers, fileServer: api.getFileServers }[job];
    vi.mocked(list).mockResolvedValue([BOTH[0]]);
    await show(server("admin"));
    expect(container.textContent).not.toContain(label);
    expect(container.textContent).toContain(JOBS.find(([other]) => other !== job)![1]);
  });
});
