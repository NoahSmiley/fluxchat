import { useShallow } from "zustand/react/shallow";
import { useNotifStore, type GlobalNotifSetting } from "@/stores/notifications.js";
import { SegmentedControl, type SegmentOption } from "@/components/ui/index.js";
import { SettingsRow, SettingsSection } from "./SettingsSection.js";

const OPTIONS: SegmentOption<GlobalNotifSetting>[] = [
  { value: "all", label: "All messages" },
  { value: "only_mentions", label: "Mentions" },
  { value: "none", label: "Nothing" },
];

const DESCRIPTIONS: Record<GlobalNotifSetting, string> = {
  all: "Every message in server channels notifies you.",
  only_mentions: "Only @everyone, @here and your @username notify you.",
  none: "Server channel messages never notify you.",
};

export function NotificationsTab() {
  const { defaultChannelSetting, setDefaultChannelSetting } = useNotifStore(useShallow((s) => ({
    defaultChannelSetting: s.defaultChannelSetting, setDefaultChannelSetting: s.setDefaultChannelSetting,
  })));

  return (
    <SettingsSection label="Notify me about">
      <SettingsRow
        label="Server messages"
        description={`${DESCRIPTIONS[defaultChannelSetting]} Channels and categories can override this.`}
      >
        <SegmentedControl
          aria-label="Server messages"
          value={defaultChannelSetting}
          onChange={setDefaultChannelSetting}
          options={OPTIONS}
        />
      </SettingsRow>
      <SettingsRow
        label="Direct messages"
        description="Every direct message notifies you. Mute a person to silence theirs."
      >
        <span className="settings-value">Always</span>
      </SettingsRow>
    </SettingsSection>
  );
}
