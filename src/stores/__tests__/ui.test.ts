import { describe, it, expect, beforeEach } from "vitest";
import { useUIStore } from "@/stores/ui.js";

describe("useUIStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.setState(useUIStore.getInitialState());
  });

  it("initial state has correct defaults", () => {
    const state = useUIStore.getState();
    expect(state.settingsOpen).toBe(false);
    expect(state.sidebarPosition).toBe("right");
  });

  it("openSettings sets settingsOpen to true", () => {
    useUIStore.getState().openSettings();
    expect(useUIStore.getState().settingsOpen).toBe(true);
  });

  it("closeSettings sets settingsOpen to false", () => {
    useUIStore.setState({ settingsOpen: true });
    useUIStore.getState().closeSettings();
    expect(useUIStore.getState().settingsOpen).toBe(false);
  });

  it("setSidebarPosition changes position", () => {
    useUIStore.getState().setSidebarPosition("left");
    expect(useUIStore.getState().sidebarPosition).toBe("left");

    useUIStore.getState().setSidebarPosition("top");
    expect(useUIStore.getState().sidebarPosition).toBe("top");

    useUIStore.getState().setSidebarPosition("bottom");
    expect(useUIStore.getState().sidebarPosition).toBe("bottom");
  });

  it("loads settings saved before the app border was removed, dropping only that key", async () => {
    localStorage.setItem("flux-ui", JSON.stringify({
      version: 0,
      state: { sidebarPosition: "right", appBorderStyle: "neon", highlightOwnMessages: false },
    }));

    await useUIStore.persist.rehydrate();

    const state = useUIStore.getState() as unknown as Record<string, unknown>;
    expect(state.sidebarPosition).toBe("right");
    expect(state.highlightOwnMessages).toBe(false);
    expect(state).not.toHaveProperty("appBorderStyle");
  });

  it("survives a saved state that is not an object", async () => {
    localStorage.setItem("flux-ui", JSON.stringify({ version: 0, state: null }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().sidebarPosition).toBe("right");
  });

  it("moves a rail saved on the old default (left) to the new one, once", async () => {
    localStorage.setItem("flux-ui", JSON.stringify({ version: 1, state: { sidebarPosition: "left" } }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().sidebarPosition).toBe("right");

    localStorage.setItem("flux-ui", JSON.stringify({ version: 2, state: { sidebarPosition: "left" } }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().sidebarPosition).toBe("left");
  });

  it("keeps a rail saved somewhere other than the old default", async () => {
    localStorage.setItem("flux-ui", JSON.stringify({ version: 1, state: { sidebarPosition: "top" } }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().sidebarPosition).toBe("top");
  });

  it("puts anyone who had picked the removed Minimal theme on Liminal, keeping their custom themes", async () => {
    const custom = { type: "custom", id: "custom-1", name: "Paper", colors: {} };
    localStorage.setItem("flux-ui", JSON.stringify({
      version: 2,
      state: { activeTheme: { type: "preset", id: "minimal" }, customThemes: [custom], spellcheck: false },
    }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState()).toMatchObject({ activeTheme: { type: "preset", id: "liminal" }, customThemes: [custom], spellcheck: false });
  });

  it("keeps a custom theme that was active", async () => {
    localStorage.setItem("flux-ui", JSON.stringify({ version: 2, state: { activeTheme: { type: "custom", id: "custom-1" } } }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().activeTheme).toEqual({ type: "custom", id: "custom-1" });
  });
});
