import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import { readFileSync } from "fs";
import { resolve } from "path";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import type { MemberWithUser, PresenceStatus } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { container, render, setupRender } from "@/test/render.js";
import { ServerSidebar } from "../ServerSidebar.js";

setupRender();

const member = (userId: string, username: string) =>
  ({ userId, serverId: "srv", role: "member", joinedAt: "", username, image: null }) as unknown as MemberWithUser;

/** Sets who is online, with their status; everyone else is offline. */
function presence(statuses: Record<string, PresenceStatus>) {
  act(() => useChatStore.setState({ userStatuses: statuses, onlineUsers: new Set(Object.keys(statuses)) }));
}

/** The rail's people as listed, an asterisk on the offline ones. */
const listed = () => [...container.querySelectorAll(".rail-member")].map((el) => {
  const name = el.getAttribute("aria-label")!.split(",")[0];
  return el.hasAttribute("data-offline") ? `${name}*` : name;
});

/** Who starts the offline group: the slot the CSS pushes to the far end. */
const offlineStart = () => [...container.querySelectorAll(".rail-member-slot[data-offline-start]")]
  .map((el) => el.querySelector(".rail-member")!.getAttribute("aria-label")!.split(",")[0]);

beforeEach(() => {
  useUIStore.setState({ sidebarPosition: "left" });
  useAuthStore.setState({ user: { id: "me", username: "me" } as never });
  useChatStore.setState({
    servers: [],
    members: [member("abe", "abe"), member("zoe", "zoe"), member("me", "me"), member("bob", "bob"), member("cy", "cy")],
  });
});

describe("the rail puts offline people at the far end", () => {
  it("lists you, then who is online, then who is offline, each by name, the offline group marked where it starts", () => {
    presence({ me: "online", zoe: "online", bob: "idle" });
    render(<ServerSidebar />);
    expect(listed()).toEqual(["me (you)", "bob", "zoe", "abe*", "cy*"]);
    expect(offlineStart()).toEqual(["abe"]);
  });

  it("moves someone to the offline group when they go offline, and back when they return", () => {
    presence({ me: "online", zoe: "online", bob: "dnd", abe: "online" });
    render(<ServerSidebar />);
    expect(listed()).toEqual(["me (you)", "abe", "bob", "zoe", "cy*"]);
    expect(offlineStart()).toEqual(["cy"]);

    presence({ me: "online", zoe: "online", bob: "dnd" });
    expect(listed()).toEqual(["me (you)", "bob", "zoe", "abe*", "cy*"]);
    expect(offlineStart()).toEqual(["abe"]);

    presence({ me: "online", zoe: "online", bob: "dnd", abe: "online", cy: "idle" });
    expect(listed()).toEqual(["me (you)", "abe", "bob", "cy", "zoe"]);
    expect(offlineStart()).toEqual([]);
  });

  it("keeps you first and out of the offline group while you're invisible", () => {
    // The server masks invisible people as offline, you included; your own status stays yours.
    act(() => useChatStore.setState({ userStatuses: { me: "invisible", bob: "online" }, onlineUsers: new Set(["bob"]) }));
    render(<ServerSidebar />);
    expect(listed()).toEqual(["me (you)", "bob", "abe*", "cy*", "zoe*"]);
    expect(offlineStart()).toEqual(["abe"]);
  });

  it("pushes the offline group to the bottom of a column and the right end of a bar", () => {
    const css = readFileSync(resolve(__dirname, "../styles/sidebar-server.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
    const column = rules.find((r) => r.selector === ".rail-member-slot[data-offline-start]");
    const bar = rules.find((r) => r.selector === '.rail:is([data-rail="top"], [data-rail="bottom"]) .rail-member-slot[data-offline-start]');
    expect(column?.body).toMatch(/margin-top:\s*auto/);
    expect(bar?.body).toMatch(/margin-top:\s*0/);
    expect(bar?.body).toMatch(/margin-left:\s*auto/);
  });
});
