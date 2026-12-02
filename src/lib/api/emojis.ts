import type { CustomEmoji, EmojiFavorites } from "@/types/shared.js";
import { del, get, post } from "./base.js";

export const getCustomEmojis = (serverId: string) => get<CustomEmoji[]>(`/servers/${serverId}/emojis`);

export const createCustomEmoji = (serverId: string, emoji: { name: string; attachmentId: string }) =>
  post<CustomEmoji>(`/servers/${serverId}/emojis`, emoji);

export const deleteCustomEmoji = (serverId: string, emojiId: string) => del(`/servers/${serverId}/emojis/${emojiId}`);

export const getEmojiFavorites = () => get<EmojiFavorites>("/me/emoji-favorites");

export const addStandardFavorite = (emoji: string) => post("/me/emoji-favorites/standard", { emoji });

export const removeStandardFavorite = (emoji: string) => del("/me/emoji-favorites/standard", { emoji });

export const addCustomFavorite = (emojiId: string) => post(`/me/emoji-favorites/custom/${emojiId}`);

export const removeCustomFavorite = (emojiId: string) => del(`/me/emoji-favorites/custom/${emojiId}`);
