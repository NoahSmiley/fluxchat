import { useState } from "react";
import { X } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useChatStore } from "@/stores/chat/index.js";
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

const APP_TABS = {
  profile: "Profile",
  appearance: "Appearance",
  notifications: "Notifications",
  voice: "Voice & Audio",
  keybinds: "Keybinds",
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

const TAB_LABELS = { ...APP_TABS, ...SERVER_TABS };
type SettingsTab = keyof typeof TAB_LABELS;

export function SettingsModal() {
  const settingsOpen = useUIStore((s) => s.settingsOpen);
  const closeSettings = useUIStore((s) => s.closeSettings);
  const server = useChatStore((s) => s.servers.find((sv) => sv.id === s.activeServerId));
  // Stays mounted while closed, so reopening returns to the last tab.
  const [activeTab, setActiveTab] = useState<SettingsTab>("profile");

  if (!settingsOpen) return null;

  const navButton = (tab: SettingsTab) => (
    <button key={tab} className={`settings-nav-item ${activeTab === tab ? "active" : ""}`} onClick={() => setActiveTab(tab)}>
      {TAB_LABELS[tab]}
    </button>
  );

  return (
    <div className="settings-page">
      <div className="settings-nav">
        <div className="settings-nav-header">
          <h2>Settings</h2>
        </div>
        {(Object.keys(APP_TABS) as SettingsTab[]).map(navButton)}
        {server && (
          <>
            <div className="settings-nav-divider">{server.name}</div>
            {(Object.keys(SERVER_TABS) as SettingsTab[]).map(navButton)}
          </>
        )}
        <div className="settings-nav-spacer" />
        <button className="settings-nav-close" onClick={closeSettings}>
          <X size={16} />
          <span>Close</span>
        </button>
      </div>

      <div className="settings-content">
        <h1 className="settings-content-title">{TAB_LABELS[activeTab]}</h1>
        {activeTab === "profile" && <ProfileTab />}
        {activeTab === "appearance" && <AppearanceTab />}
        {activeTab === "notifications" && <NotificationsTab />}
        {activeTab === "voice" && <VoiceTab />}
        {activeTab === "keybinds" && <KeybindsTab />}
        {activeTab === "updates" && <UpdatesTab />}
        {activeTab === "spotify" && <SpotifyTab />}
        {activeTab === "debug" && <DebugTab />}
        {server && activeTab === "server-overview" && <ServerOverviewTab server={server} />}
        {server && activeTab === "server-members" && <ServerMembersTab server={server} />}
        {server && activeTab === "server-emojis" && <EmojiTab server={server} />}
        {server && activeTab === "server-soundboard" && <SoundboardTab serverId={server.id} />}
      </div>
    </div>
  );
}
