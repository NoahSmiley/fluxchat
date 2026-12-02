import { post } from "./base.js";

export interface VoiceTokenResponse {
  token: string;
  url: string;
  screenToken: string | null;
  screenUrl: string | null;
}

/** `viewer` tokens join as a separate, subscribe-only identity (used by pop-out windows). */
export const getVoiceToken = (channelId: string, { viewer = false } = {}) =>
  post<VoiceTokenResponse>("/voice/token", { channelId, ...(viewer && { viewer: true }) });
