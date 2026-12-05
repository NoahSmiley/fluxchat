import { useRef, useState, type ReactNode, type UIEvent } from "react";
import { X } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Dialog, IconButton } from "@/components/ui/index.js";
import { SoundboardTab } from "./music/SoundboardTab.js";
import { AppearanceTab } from "./settings/AppearanceTab.js";
import { DebugTab } from "./settings/DebugTab.js";
import { EmojiTab } from "./settings/EmojiTab.js";
import { KeybindsTab } from "./settings/KeybindsTab.js";
import { NotificationsTab } from "./settings/NotificationsTab.js";
import { ProfileTab } from "./settings/ProfileTab.js";
import { ServerMembersTab } from "./settings/ServerMembersTab.js";
import { ServerOverviewTab } from "./settings/ServerOverviewTab.js";
import { SpotifyTab } from "./settings/SpotifyTab.js";
import { UpdatesTab } from "./settings/UpdatesTab.js";
import { VoiceTab } from "./settings/VoiceTab.js";

const USER_TABS = {
  profile: "Profile",
  appearance: "Appearance",
  notifications: "Notifications",
  voice: "Voice & Audio",
  keybinds: "Keybinds",
} as const;

const APP_TABS = {
  updates: "Updates",
  spotify: "Spotify",
  debug: "Debug",
} as const;

const SERVER_TABS = {
  "server-overview": "Overview",
  "server-members": "Members",
  "server-emojis": "Emojis",
  "server-soundboard": "Soundboard",
} as const;

const TAB_LABELS = { ...USER_TABS, ...APP_TABS, ...SERVER_TABS };
export type SettingsTab = keyof typeof TAB_LABELS;

const tabsOf = (group: object) => Object.keys(group) as SettingsTab[];

/**
 * The settings sheet: a centered dialog with grouped navigation on the left and the page on the
 * right. SettingsModal drives it; dev fixtures render it around a page in a chosen state.
 */
export function SettingsSheet({ open, onClose, tab, onSelect, serverName, children }: {
  open: boolean;
  onClose: () => void;
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  /** The active server's name; its pages are listed when there is one. */
  serverName?: string;
  children: ReactNode;
}) {
  const [scrolled, setScrolled] = useState(false);
  // Opening puts focus on the current page's nav item, so Tab starts from where you are.
  const activeItem = useRef<HTMLButtonElement>(null);

  const group = (label: string, tabs: SettingsTab[]) => (
    <div className="settings-nav-group" role="group" aria-label={label}>
      <div className="settings-nav-label type-2xs truncate" aria-hidden="true">{label}</div>
      {tabs.map((t) => (
        <button
          key={t}
          ref={t === tab ? activeItem : undefined}
          type="button"
          className="settings-nav-item"
          aria-current={t === tab ? "page" : undefined}
          onClick={() => {
            setScrolled(false);
            onSelect(t);
          }}
        >
          {TAB_LABELS[t]}
        </button>
      ))}
    </div>
  );

  return (
    <Dialog open={open} onClose={onClose} size="sheet" bare aria-label="Settings" initialFocus={activeItem}>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings">
          {group("User", tabsOf(USER_TABS))}
          {group("App", tabsOf(APP_TABS))}
          {serverName && group(serverName, tabsOf(SERVER_TABS))}
        </nav>

        <div className="settings-main">
          <header className="settings-header" data-scrolled={scrolled || undefined}>
            <h1 className="settings-title">{TAB_LABELS[tab]}</h1>
            <IconButton label="Close" shortcut="Esc" icon={<X />} size="sm" tooltipSide="bottom" onClick={onClose} />
          </header>
          {/* Keyed by page, so each page opens at its top. */}
          <div
            key={tab}
            className="settings-scroll"
            onScroll={(e: UIEvent<HTMLDivElement>) => setScrolled(e.currentTarget.scrollTop > 0)}
          >
            {children}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

export function SettingsModal() {
  const settingsOpen = useUIStore((s) => s.settingsOpen);
  const closeSettings = useUIStore((s) => s.closeSettings);
  const server = useChatStore((s) => s.servers.find((sv) => sv.id === s.activeServerId));
  // Stays mounted while closed, so reopening returns to the last page.
  const [activeTab, setActiveTab] = useState<SettingsTab>("profile");
  const tab = !server && activeTab.startsWith("server-") ? "profile" : activeTab;

  return (
    <SettingsSheet open={settingsOpen} onClose={closeSettings} tab={tab} onSelect={setActiveTab} serverName={server?.name}>
      {tab === "profile" && <ProfileTab />}
      {tab === "appearance" && <AppearanceTab />}
      {tab === "notifications" && <NotificationsTab />}
      {tab === "voice" && <VoiceTab />}
      {tab === "keybinds" && <KeybindsTab />}
      {tab === "updates" && <UpdatesTab />}
      {tab === "spotify" && <SpotifyTab />}
      {tab === "debug" && <DebugTab />}
      {server && tab === "server-overview" && <ServerOverviewTab server={server} />}
      {server && tab === "server-members" && <ServerMembersTab server={server} />}
      {server && tab === "server-emojis" && <EmojiTab server={server} />}
      {server && tab === "server-soundboard" && <SoundboardTab serverId={server.id} />}
    </SettingsSheet>
  );
}
