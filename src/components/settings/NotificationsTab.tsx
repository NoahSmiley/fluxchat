import { useShallow } from "zustand/react/shallow";
import { useNotifStore, type GlobalNotifSetting } from "@/stores/notifications.js";
import { SettingsCard } from "./SettingsCard.js";

const OPTIONS: { value: GlobalNotifSetting; label: string; description: string }[] = [
  { value: "all", label: "All Messages", description: "Get notified for every message in server channels" },
  { value: "only_mentions", label: "Only @Mentions", description: "Only notify for @everyone, @here, or your @username" },
  { value: "none", label: "Nothing", description: "Never notify for server channel messages" },
];

export function NotificationsTab() {
  const { defaultChannelSetting, setDefaultChannelSetting } = useNotifStore(useShallow((s) => ({
    defaultChannelSetting: s.defaultChannelSetting, setDefaultChannelSetting: s.setDefaultChannelSetting,
  })));

  return (
    <>
      <SettingsCard
        title="Direct Messages"
        description="You'll always be notified for every direct message. Mute individual users to suppress their notifications."
      />
      <SettingsCard
        title="Server Messages"
        description="Default notification behavior for server text channels. Individual channels and categories can override this."
      >
        {OPTIONS.map((opt) => (
          <label key={opt.value} className="settings-radio-row">
            <input
              type="radio"
              name="channel-notif"
              checked={defaultChannelSetting === opt.value}
              onChange={() => setDefaultChannelSetting(opt.value)}
              className="settings-radio"
            />
            <div className="settings-row-info">
              <span className="settings-row-label">{opt.label}</span>
              <span className="settings-row-desc">{opt.description}</span>
            </div>
          </label>
        ))}
      </SettingsCard>
    </>
  );
}
