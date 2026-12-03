import { describe, it, expect, beforeEach } from "vitest";
import { useUIStore } from "@/stores/ui.js";

describe("useUIStore", () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.setState({
      settingsOpen: false,
      sidebarPosition: "left",
    });
  });

  it("initial state has correct defaults", () => {
    const state = useUIStore.getState();
    expect(state.settingsOpen).toBe(false);
    expect(state.sidebarPosition).toBe("left");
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
    useUIStore.getState().setSidebarPosition("right");
    expect(useUIStore.getState().sidebarPosition).toBe("right");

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
    expect(useUIStore.getState().sidebarPosition).toBe("left");
  });
});
