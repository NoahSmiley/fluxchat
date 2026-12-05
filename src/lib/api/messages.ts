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

/** The options go out as query parameters in snake case: senderId is sender_id. */
export function searchServerMessages(serverId: string, options: ServerSearchOptions) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value) params.set(key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), value);
  }
  return get<{ items: Message[] }>(`/servers/${serverId}/messages/search?${params}`);
}

export const getReactions = (messageIds: string[]) => get<Reaction[]>(`/messages/reactions?ids=${messageIds.join(",")}`);
