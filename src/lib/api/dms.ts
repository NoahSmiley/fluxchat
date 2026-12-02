import type { DMChannel, DMMessage, PaginatedResponse } from "@/types/shared.js";
import { cursorQuery, get, post } from "./base.js";

export const getDMChannels = () => get<DMChannel[]>("/dms");

export const createDM = (userId: string) => post<DMChannel>("/dms", { userId });

export const getDMMessages = (dmChannelId: string, cursor?: string) =>
  get<PaginatedResponse<DMMessage>>(`/dms/${dmChannelId}/messages${cursorQuery(cursor)}`);

export const searchDMMessages = (dmChannelId: string, query: string) =>
  get<{ items: DMMessage[] }>(`/dms/${dmChannelId}/messages/search?q=${encodeURIComponent(query)}`);
