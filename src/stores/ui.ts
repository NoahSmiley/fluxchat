import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ActiveTheme, CustomTheme } from "@/lib/themes.js";

export type SidebarPosition = "left" | "top" | "right" | "bottom";

const DEFAULT_THEME: ActiveTheme = { type: "preset", id: "liminal" };

/**
 * Version 1 dropped the animated app border. Settings saved before it (version 0) still carry an
 * `appBorderStyle` key; drop it so it never reaches the state.
 *
 * Version 2 moved the rail's default from the left edge to the right. Settings saved before it
 * that still have the old default move with it.
 *
 * Version 3 removed the Minimal theme. Anyone who had picked it lands on Liminal.
 */
const PERSIST_VERSION = 3;
const REMOVED_KEYS = ["appBorderStyle"];

function migratePersistedUI(persisted: unknown, version: number): Partial<UIState> {
  if (!persisted || typeof persisted !== "object") return {};
  const kept = Object.fromEntries(
    Object.entries(persisted).filter(([key]) => !REMOVED_KEYS.includes(key)),
  ) as Partial<UIState>;
  if (version < 2 && kept.sidebarPosition === "left") kept.sidebarPosition = "right";
  if (kept.activeTheme?.type === "preset" && kept.activeTheme.id !== "liminal") kept.activeTheme = DEFAULT_THEME;
  return kept;
}

interface UIState {
  settingsOpen: boolean;
  /** The page the sheet was last asked to open at ("voice"); the sheet takes it as it opens. */
  settingsPage: string | null;
  sidebarPosition: SidebarPosition;
  highlightOwnMessages: boolean;
  spellcheck: boolean;
  showSendButton: boolean;
  betaUpdates: boolean;
  activeTheme: ActiveTheme;
  customThemes: CustomTheme[];

  openSettings: () => void;
  /** Opens the sheet at one page (a key in SettingsModal's tabs, such as "voice"). */
  openSettingsAt: (page: string) => void;
  closeSettings: () => void;
  setSidebarPosition: (pos: SidebarPosition) => void;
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
      settingsPage: null,
      sidebarPosition: "right",
      highlightOwnMessages: true,
      spellcheck: true,
      showSendButton: true,
      betaUpdates: false,
      activeTheme: DEFAULT_THEME,
      customThemes: [],

      openSettings: () => set({ settingsOpen: true }),
      openSettingsAt: (page) => set({ settingsOpen: true, settingsPage: page }),
      closeSettings: () => set({ settingsOpen: false, settingsPage: null }),
      setSidebarPosition: (sidebarPosition) => set({ sidebarPosition }),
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
      version: PERSIST_VERSION,
      migrate: migratePersistedUI,
      // Everything but the open sheet (the actions are functions, which JSON leaves out).
      partialize: ({ settingsOpen: _settingsOpen, settingsPage: _settingsPage, ...saved }) => saved,
    },
  ),
);
