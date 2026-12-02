import { create } from "zustand";
import { persist } from "zustand/middleware";

export type CategoryNotifSetting = "all" | "only_mentions" | "none";
export type GlobalNotifSetting = CategoryNotifSetting;
/** "default" defers to the channel's category, then to the global default. */
export type ChannelNotifSetting = CategoryNotifSetting | "default";

/** Mutes store an expiry in Unix ms, or -1 for "until I turn it back on". */
export const isMuteActive = (until: number | undefined) => until !== undefined && (until === -1 || Date.now() < until);

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

interface NotifState {
  channelSettings: Record<string, ChannelNotifSetting>;
  categorySettings: Record<string, CategoryNotifSetting>;
  mutedChannels: Record<string, number>;
  mutedCategories: Record<string, number>;
  mutedUsers: string[];
  /** Channels and categories whose @mention badges are suppressed as well. */
  mutedMentionChannels: Record<string, boolean>;
  mutedMentionCategories: Record<string, boolean>;
  /** For server text channels without a channel or category setting. */
  defaultChannelSetting: GlobalNotifSetting;

  setChannelSetting: (channelId: string, setting: ChannelNotifSetting) => void;
  setCategorySetting: (categoryId: string, setting: CategoryNotifSetting) => void;
  setDefaultChannelSetting: (setting: GlobalNotifSetting) => void;
  muteChannel: (channelId: string, untilMs: number) => void;
  unmuteChannel: (channelId: string) => void;
  muteCategory: (categoryId: string, untilMs: number) => void;
  unmuteCategory: (categoryId: string) => void;
  muteUser: (userId: string) => void;
  unmuteUser: (userId: string) => void;
  setMuteChannelMentions: (channelId: string, muted: boolean) => void;
  setMuteCategoryMentions: (categoryId: string, muted: boolean) => void;
  isChannelMuted: (channelId: string) => boolean;
  isCategoryMuted: (categoryId: string) => boolean;
  isUserMuted: (userId: string) => boolean;
  isChannelMentionMuted: (channelId: string) => boolean;
  isCategoryMentionMuted: (categoryId: string) => boolean;
  getEffectiveChannelSetting: (channelId: string, categoryId?: string | null) => GlobalNotifSetting;
}

export const useNotifStore = create<NotifState>()(
  persist(
    (set, get) => ({
      channelSettings: {},
      categorySettings: {},
      mutedChannels: {},
      mutedCategories: {},
      mutedUsers: [],
      mutedMentionChannels: {},
      mutedMentionCategories: {},
      defaultChannelSetting: "only_mentions",

      setChannelSetting: (channelId, setting) =>
        set((s) => ({ channelSettings: { ...s.channelSettings, [channelId]: setting } })),
      setCategorySetting: (categoryId, setting) =>
        set((s) => ({ categorySettings: { ...s.categorySettings, [categoryId]: setting } })),
      setDefaultChannelSetting: (defaultChannelSetting) => set({ defaultChannelSetting }),

      muteChannel: (channelId, untilMs) => set((s) => ({ mutedChannels: { ...s.mutedChannels, [channelId]: untilMs } })),
      unmuteChannel: (channelId) => set((s) => ({ mutedChannels: without(s.mutedChannels, channelId) })),
      muteCategory: (categoryId, untilMs) =>
        set((s) => ({ mutedCategories: { ...s.mutedCategories, [categoryId]: untilMs } })),
      unmuteCategory: (categoryId) => set((s) => ({ mutedCategories: without(s.mutedCategories, categoryId) })),
      muteUser: (userId) =>
        set((s) => ({ mutedUsers: s.mutedUsers.includes(userId) ? s.mutedUsers : [...s.mutedUsers, userId] })),
      unmuteUser: (userId) => set((s) => ({ mutedUsers: s.mutedUsers.filter((id) => id !== userId) })),
      setMuteChannelMentions: (channelId, muted) =>
        set((s) => ({ mutedMentionChannels: { ...s.mutedMentionChannels, [channelId]: muted } })),
      setMuteCategoryMentions: (categoryId, muted) =>
        set((s) => ({ mutedMentionCategories: { ...s.mutedMentionCategories, [categoryId]: muted } })),

      isChannelMuted: (channelId) => isMuteActive(get().mutedChannels[channelId]),
      isCategoryMuted: (categoryId) => isMuteActive(get().mutedCategories[categoryId]),
      isUserMuted: (userId) => get().mutedUsers.includes(userId),
      isChannelMentionMuted: (channelId) => get().mutedMentionChannels[channelId] === true,
      isCategoryMentionMuted: (categoryId) => get().mutedMentionCategories[categoryId] === true,

      getEffectiveChannelSetting: (channelId, categoryId) => {
        const { channelSettings, categorySettings, defaultChannelSetting } = get();
        const channelPref = channelSettings[channelId] ?? "default";
        if (channelPref !== "default") return channelPref;
        return (categoryId && categorySettings[categoryId]) || defaultChannelSetting;
      },
    }),
    // Every data field persists; JSON drops the functions.
    { name: "flux-notif-prefs" },
  ),
);
