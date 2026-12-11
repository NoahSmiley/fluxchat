import { useRef, useState, type UIEvent } from "react";
import { X } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Dialog, IconButton, SlideSwap, sideInOrder } from "@/components/ui/index.js";
import { SoundboardTab } from "./music/SoundboardTab.js";
import { AppearanceTab } from "./settings/AppearanceTab.js";
import { AuditLogTab } from "./settings/audit/AuditLogTab.js";
import { DebugTab } from "./settings/DebugTab.js";
import { EmojiTab } from "./settings/EmojiTab.js";
import { KeybindsTab } from "./settings/KeybindsTab.js";
import { NotificationsTab } from "./settings/NotificationsTab.js";
import { PrivacyTab } from "./settings/PrivacyTab.js";
import { ProfileTab } from "./settings/ProfileTab.js";
import { ServerMembersTab } from "./settings/ServerMembersTab.js";
import { ServerOverviewTab } from "./settings/ServerOverviewTab.js";
import { StickersTab } from "./settings/StickersTab.js";
import { UpdatesTab } from "./settings/UpdatesTab.js";
import { VoiceTab } from "./settings/VoiceTab.js";

const USER_TABS = {
  profile: "Profile",
  appearance: "Appearance",
  notifications: "Notifications",
  voice: "Voice & Audio",
  keybinds: "Keybinds",
  privacy: "Privacy",
} as const;

const APP_TABS = {
  updates: "Updates",
  debug: "Debug",
} as const;

const SERVER_TABS = {
  "server-overview": "Overview",
  "server-members": "Members",
  "server-emojis": "Emojis",
  "server-stickers": "Stickers",
  "server-soundboard": "Soundboard",
  // Admins only.
  "server-audit": "Audit log",
} as const;

const TAB_LABELS = { ...USER_TABS, ...APP_TABS, ...SERVER_TABS };
/** The pages in the order the nav lists them, top to bottom. */
const TAB_ORDER = Object.keys(TAB_LABELS);
type SettingsTab = keyof typeof TAB_LABELS;

const tabsOf = (group: object) => Object.keys(group) as SettingsTab[];

/**
 * The settings sheet: a centered dialog with grouped navigation on the left and the page on the
 * right. The active server's pages are listed when there is one.
 */
export function SettingsModal() {
  const settingsOpen = useUIStore((s) => s.settingsOpen);
  const closeSettings = useUIStore((s) => s.closeSettings);
  const server = useChatStore((s) => s.servers.find((sv) => sv.id === s.activeServerId));
  // Stays mounted while closed, so reopening returns to the last page.
  const [activeTab, setActiveTab] = useState<SettingsTab>("profile");
  // Opened at a page (the mic button's menu opens Voice & Audio to set the push-to-talk key).
  const settingsPage = useUIStore((s) => s.settingsPage);
  const [takenPage, setTakenPage] = useState<string | null>(null);
  if (settingsPage !== takenPage) {
    setTakenPage(settingsPage);
    if (settingsPage && settingsPage in TAB_LABELS) setActiveTab(settingsPage as SettingsTab);
  }
  const isAdmin = server?.role === "owner" || server?.role === "admin";
  // Someone demoted while reading the audit log lands on the server's overview.
  const tab = !server && activeTab.startsWith("server-") ? "profile" : !isAdmin && activeTab === "server-audit" ? "server-overview" : activeTab;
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
            setActiveTab(t);
          }}
        >
          {TAB_LABELS[t]}
        </button>
      ))}
    </div>
  );

  return (
    <Dialog open={settingsOpen} onClose={closeSettings} size="sheet" bare aria-label="Settings" initialFocus={activeItem}>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings">
          {group("User", tabsOf(USER_TABS))}
          {group("App", tabsOf(APP_TABS))}
          {server?.name && group(server.name, tabsOf(SERVER_TABS).filter((t) => isAdmin || t !== "server-audit"))}
        </nav>

        <div className="settings-main">
          <header className="settings-header" data-scrolled={scrolled || undefined}>
            <h1 className="settings-title">{TAB_LABELS[tab]}</h1>
            <IconButton label="Close" shortcut="Esc" icon={<X />} size="sm" tooltipSide="bottom" onClick={closeSettings} />
          </header>
          {/* Keyed by page, so each page opens at its top. Another page slides in from its side of
              the list (one further down comes up from below) as the one before slides away. */}
          <SlideSwap swapKey={tab} from={sideInOrder(TAB_ORDER, "y")} className="settings-swap">
            <div
              key={tab}
              className="settings-scroll"
              onScroll={(e: UIEvent<HTMLDivElement>) => setScrolled(e.currentTarget.scrollTop > 0)}
            >
              {tab === "profile" && <ProfileTab />}
              {tab === "appearance" && <AppearanceTab />}
              {tab === "notifications" && <NotificationsTab />}
              {tab === "voice" && <VoiceTab />}
              {tab === "keybinds" && <KeybindsTab />}
              {tab === "privacy" && <PrivacyTab />}
              {tab === "updates" && <UpdatesTab />}
              {tab === "debug" && <DebugTab />}
              {server && tab === "server-overview" && <ServerOverviewTab server={server} />}
              {server && tab === "server-members" && <ServerMembersTab server={server} />}
              {server && tab === "server-emojis" && <EmojiTab server={server} />}
              {server && tab === "server-stickers" && <StickersTab server={server} />}
              {server && tab === "server-soundboard" && <SoundboardTab serverId={server.id} />}
              {server && tab === "server-audit" && <AuditLogTab server={server} />}
            </div>
          </SlideSwap>
        </div>
      </div>
    </Dialog>
  );
}
