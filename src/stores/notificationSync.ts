import type { NotificationSettings } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useNotifStore } from "./notifications.js";

/**
 * Keeps the notification settings on the server (GET/PUT /api/me/notification-settings), so your
 * devices share them and the phone's notifications follow them. The store's local copy stays, for
 * when the server can't be reached: on each connect the server's copy replaces it; changes go up a
 * moment after they are made; a save on another device arrives as `notification_settings`. The
 * first time, a server that has none takes this computer's, if it has any of its own.
 */

/** How long a change waits before it is saved, so a run of changes is saved once. */
const SAVE_DELAY_MS = 800;

function settingsOf(state: NotificationSettings): NotificationSettings {
  const { defaultChannelSetting, channelSettings, categorySettings, mutedChannels, mutedCategories,
    mutedMentionChannels, mutedMentionCategories } = state;
  return { defaultChannelSetting, channelSettings, categorySettings, mutedChannels, mutedCategories,
    mutedMentionChannels, mutedMentionCategories };
}

/** The settings as text that doesn't depend on the order keys were set in. */
function fingerprint(settings: NotificationSettings): string {
  return JSON.stringify(settingsOf(settings), (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value);
}

const isDefault = (settings: NotificationSettings) =>
  settings.defaultChannelSetting === "only_mentions" &&
  [settings.channelSettings, settings.categorySettings, settings.mutedChannels, settings.mutedCategories,
    settings.mutedMentionChannels, settings.mutedMentionCategories].every((map) => Object.keys(map).length === 0);

/** Starts keeping the signed-in person's settings in step with the server; returns the stop. */
export function startNotificationSync(): () => void {
  // What the server has, as a fingerprint; null until it is known (and for a server that keeps none).
  let synced: string | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  const apply = (settings: NotificationSettings) => {
    synced = fingerprint(settings);
    useNotifStore.setState(settingsOf(settings));
  };

  const save = async (settings: NotificationSettings) => {
    try {
      await api.putNotificationSettings(settings);
      synced = fingerprint(settings);
    } catch (e) {
      dbg("notif", "Saving notification settings failed", e);
    }
  };

  const load = async () => {
    try {
      const { settings, stored } = await api.getNotificationSettings();
      const local = settingsOf(useNotifStore.getState());
      if (stored) apply(settings);
      // The first time: this computer's own settings become everyone's.
      else if (!isDefault(local)) await save(local);
      else synced = fingerprint(local);
    } catch (e) {
      // A server from before it kept them: the settings stay this computer's.
      dbg("notif", "Notification settings unavailable", e);
    }
  };

  const stopConnect = gateway.onConnect(() => void load());
  const stopEvents = gateway.on((event) => {
    if (event.type === "notification_settings") apply(event.settings);
  });
  const stopChanges = useNotifStore.subscribe((state) => {
    if (synced === null) return;
    clearTimeout(saveTimer);
    // Back to what the server has: nothing to save.
    if (fingerprint(state) === synced) return;
    saveTimer = setTimeout(() => void save(settingsOf(useNotifStore.getState())), SAVE_DELAY_MS);
  });
  if (gateway.getStatus() === "open") void load();

  return () => {
    clearTimeout(saveTimer);
    stopConnect();
    stopEvents();
    stopChanges();
  };
}
