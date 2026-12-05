import { describe, it, expect, beforeEach } from "vitest";
import { useNotifStore } from "@/stores/notifications.js";

const INITIAL = useNotifStore.getState();
const store = () => useNotifStore.getState();

beforeEach(() => {
  useNotifStore.setState({
    channelSettings: {},
    categorySettings: {},
    mutedChannels: {},
    mutedCategories: {},
    mutedMentionChannels: {},
    mutedMentionCategories: {},
    defaultChannelSetting: "only_mentions",
  });
});

describe("notification settings", () => {
  it("default to mentions only", () => {
    expect(INITIAL.defaultChannelSetting).toBe("only_mentions");
  });

  it("take the channel's setting, else its category's, else the default", () => {
    store().setChannelSetting("ch1", "none");
    store().setChannelSetting("ch2", "default");
    store().setCategorySetting("cat1", "all");
    store().setCategorySetting("cat2", "none");

    expect(store().getEffectiveChannelSetting("ch1", "cat1")).toBe("none");
    expect(store().getEffectiveChannelSetting("ch2", "cat1")).toBe("all");
    expect(store().getEffectiveChannelSetting("ch3", "cat2")).toBe("none");
    expect(store().getEffectiveChannelSetting("ch2", "cat-unset")).toBe("only_mentions");
    store().setDefaultChannelSetting("all");
    expect(store().getEffectiveChannelSetting("ch2", null)).toBe("all");
  });

  it("mute until a time or until turned back on, each channel and category on its own", () => {
    store().muteChannel("ch1", -1);
    store().muteChannel("ch2", Date.now() + 60_000);
    store().muteChannel("ch3", Date.now() - 60_000);
    store().muteCategory("cat1", -1);
    store().muteCategory("cat2", Date.now() + 60_000);
    store().unmuteChannel("ch2");
    store().unmuteCategory("cat1");

    expect(["ch1", "ch2", "ch3", "ch4"].map(store().isChannelMuted)).toEqual([true, false, false, false]);
    expect(["cat1", "cat2"].map(store().isCategoryMuted)).toEqual([false, true]);
  });

  it("mute mention badges per channel and category", () => {
    store().setMuteChannelMentions("ch1", true);
    store().setMuteChannelMentions("ch2", true);
    store().setMuteChannelMentions("ch2", false);
    store().setMuteCategoryMentions("cat1", true);
    store().setMuteCategoryMentions("cat2", false);

    expect(["ch1", "ch2", "ch3"].map(store().isChannelMentionMuted)).toEqual([true, false, false]);
    expect(["cat1", "cat2", "cat3"].map(store().isCategoryMentionMuted)).toEqual([true, false, false]);
  });

  it("persist under flux-notif-prefs", () => {
    store().setChannelSetting("ch1", "all");
    store().setCategorySetting("cat1", "none");
    store().muteChannel("ch2", -1);
    store().muteCategory("cat2", -1);
    store().setMuteChannelMentions("ch3", true);
    store().setMuteCategoryMentions("cat3", true);
    store().setDefaultChannelSetting("all");

    expect(JSON.parse(localStorage.getItem("flux-notif-prefs")!).state).toEqual({
      channelSettings: { ch1: "all" },
      categorySettings: { cat1: "none" },
      mutedChannels: { ch2: -1 },
      mutedCategories: { cat2: -1 },
      mutedMentionChannels: { ch3: true },
      mutedMentionCategories: { cat3: true },
      defaultChannelSetting: "all",
    });
  });
});
