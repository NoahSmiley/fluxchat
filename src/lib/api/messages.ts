import type { Message, PaginatedResponse, Reaction } from "@/types/shared.js";
import { cursorQuery, get } from "./base.js";

export const getMessages = (channelId: string, cursor?: string) =>
  get<PaginatedResponse<Message>>(`/channels/${channelId}/messages${cursorQuery(cursor)}`);

interface ServerSearchOptions {
  q?: string;
  senderId?: string;
  channelId?: string;
  has?: string;
  mentionsUsername?: string;
  before?: string;
  on?: string;
  after?: string;
}

export function searchServerMessages(serverId: string, options: ServerSearchOptions) {
  const params = new URLSearchParams();
  if (options.q) params.set("q", options.q);
  if (options.senderId) params.set("sender_id", options.senderId);
  if (options.channelId) params.set("channel_id", options.channelId);
  if (options.has) params.set("has", options.has);
  if (options.mentionsUsername) params.set("mentions_username", options.mentionsUsername);
  if (options.before) params.set("before", options.before);
  if (options.on) params.set("on", options.on);
  if (options.after) params.set("after", options.after);
  return get<{ items: Message[] }>(`/servers/${serverId}/messages/search?${params}`);
}

export const getReactions = (messageIds: string[]) => get<Reaction[]>(`/messages/reactions?ids=${messageIds.join(",")}`);
