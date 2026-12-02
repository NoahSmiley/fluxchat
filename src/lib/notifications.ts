import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/store.js";
import { useNotifStore } from "@/stores/notifications.js";
import { dbg } from "./debug.js";
import { EVERYONE_MENTION_RE, HERE_MENTION_RE, mentionPattern } from "./mention.js";
import { isTauri } from "./tauri.js";

// Opt-outs from an older settings screen; still honoured for users who set them.
const soundEnabled = () => localStorage.getItem("flux-sound-enabled") !== "false";
const desktopNotificationsEnabled = () => localStorage.getItem("flux-notifications-enabled") !== "false";

function isDoNotDisturb(): boolean {
  const userId = useAuthStore.getState().user?.id;
  return !!userId && useChatStore.getState().userStatuses[userId] === "dnd";
}

/** Short two-tone chime. */
export function playMessageSound() {
  if (!soundEnabled() || isDoNotDisturb()) return;
  try {
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.value = 0.08;

    const low = ctx.createOscillator();
    low.type = "sine";
    low.frequency.value = 800;
    low.connect(gain);
    low.start();
    low.stop(ctx.currentTime + 0.08);

    const high = ctx.createOscillator();
    high.type = "sine";
    high.frequency.value = 1000;
    high.connect(gain);
    high.start(ctx.currentTime + 0.08);
    high.stop(ctx.currentTime + 0.12);

    gain.gain.setValueAtTime(0.08, ctx.currentTime + 0.1);
    gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.15);
    setTimeout(() => ctx.close(), 300);
  } catch {
    // No audio output available.
  }
}

export function showDesktopNotification(title: string, text: string) {
  if (!desktopNotificationsEnabled() || isDoNotDisturb()) return;
  const body = text.length > 100 ? text.slice(0, 100) + "..." : text;

  if (isTauri) {
    import("@tauri-apps/plugin-notification")
      .then(async ({ isPermissionGranted, sendNotification }) => {
        if (await isPermissionGranted()) sendNotification({ title, body });
      })
      .catch((e) => dbg("notif", "Desktop notification failed", e));
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    new Notification(title, { body, silent: true });
  }
}

export function requestNotificationPermission() {
  if (isTauri) {
    import("@tauri-apps/plugin-notification")
      .then(async ({ isPermissionGranted, requestPermission }) => {
        if (!(await isPermissionGranted())) await requestPermission();
      })
      .catch((e) => dbg("notif", "Notification permission request failed", e));
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    Notification.requestPermission();
  }
}

/**
 * Whether a server channel message should notify, given mutes and the channel's
 * effective setting ("only_mentions" by default). DMs don't go through this.
 */
export function shouldNotifyChannel(
  channelId: string,
  senderId: string,
  content: string,
  categoryId?: string | null,
  selfUsername?: string,
): boolean {
  if (isDoNotDisturb()) return false;

  const notif = useNotifStore.getState();
  if (notif.isUserMuted(senderId) || notif.isChannelMuted(channelId)) return false;
  if (categoryId && notif.isCategoryMuted(categoryId)) return false;

  const setting = notif.getEffectiveChannelSetting(channelId, categoryId);
  if (setting === "none") return false;

  const reason = setting === "all" ? "setting_all"
    : EVERYONE_MENTION_RE.test(content) ? "@everyone"
    : HERE_MENTION_RE.test(content) ? "@here"
    : selfUsername && mentionPattern(selfUsername).test(content) ? `@${selfUsername}`
    : null;
  if (reason) dbg("notif", `shouldNotify=true reason=${reason} channel=${channelId}`);
  return reason !== null;
}
