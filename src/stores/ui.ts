import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ActiveTheme, CustomTheme } from "@/lib/themes.js";

export type SidebarPosition = "left" | "top" | "right" | "bottom";
export type AppBorderStyle = "none" | "chroma" | "pulse" | "wave" | "ember" | "frost" | "neon" | "galaxy";

const DEFAULT_THEME: ActiveTheme = { type: "preset", id: "liminal" };

interface UIState {
  settingsOpen: boolean;
  sidebarPosition: SidebarPosition;
  appBorderStyle: AppBorderStyle;
  highlightOwnMessages: boolean;
  spellcheck: boolean;
  showSendButton: boolean;
  betaUpdates: boolean;
  activeTheme: ActiveTheme;
  customThemes: CustomTheme[];

  openSettings: () => void;
  closeSettings: () => void;
  setSidebarPosition: (pos: SidebarPosition) => void;
  setAppBorderStyle: (style: AppBorderStyle) => void;
  setHighlightOwnMessages: (val: boolean) => void;
  setSpellcheck: (val: boolean) => void;
  setShowSendButton: (val: boolean) => void;
  setBetaUpdates: (val: boolean) => void;
  setActiveTheme: (theme: ActiveTheme) => void;
  addCustomTheme: (theme: CustomTheme) => void;
  updateCustomTheme: (id: string, updates: Partial<Pick<CustomTheme, "name" | "colors">>) => void;
  deleteCustomTheme: (id: string) => void;
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      settingsOpen: false,
      sidebarPosition: "left",
      appBorderStyle: "none",
      highlightOwnMessages: true,
      spellcheck: true,
      showSendButton: true,
      betaUpdates: false,
      activeTheme: DEFAULT_THEME,
      customThemes: [],

      openSettings: () => set({ settingsOpen: true }),
      closeSettings: () => set({ settingsOpen: false }),
      setSidebarPosition: (sidebarPosition) => set({ sidebarPosition }),
      setAppBorderStyle: (appBorderStyle) => set({ appBorderStyle }),
      setHighlightOwnMessages: (highlightOwnMessages) => set({ highlightOwnMessages }),
      setSpellcheck: (spellcheck) => set({ spellcheck }),
      setShowSendButton: (showSendButton) => set({ showSendButton }),
      setBetaUpdates: (betaUpdates) => set({ betaUpdates }),
      setActiveTheme: (activeTheme) => set({ activeTheme }),
      addCustomTheme: (theme) => set((s) => ({ customThemes: [...s.customThemes, theme] })),
      updateCustomTheme: (id, updates) =>
        set((s) => ({ customThemes: s.customThemes.map((t) => (t.id === id ? { ...t, ...updates } : t)) })),
      deleteCustomTheme: (id) =>
        set((s) => ({
          customThemes: s.customThemes.filter((t) => t.id !== id),
          ...(s.activeTheme.type === "custom" && s.activeTheme.id === id && { activeTheme: DEFAULT_THEME }),
        })),
    }),
    {
      name: "flux-ui",
      partialize: (s) => ({
        sidebarPosition: s.sidebarPosition,
        appBorderStyle: s.appBorderStyle,
        highlightOwnMessages: s.highlightOwnMessages,
        spellcheck: s.spellcheck,
        showSendButton: s.showSendButton,
        betaUpdates: s.betaUpdates,
        activeTheme: s.activeTheme,
        customThemes: s.customThemes,
      }),
    },
  ),
);
