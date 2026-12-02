import { post } from "./base.js";

export interface VoiceTokenResponse {
  /** The voice room (the channel): microphones only. */
  token: string;
  url: string;
  /** The screen room on the same server: screen share and its audio (null from older servers). */
  screenToken: string | null;
  screenUrl: string | null;
}

/**
 * `viewer` tokens join the screen room as a separate, subscribe-only identity (pop-out windows);
 * both pairs then point at the screen room.
 */
export const getVoiceToken = (channelId: string, { viewer = false } = {}) =>
  post<VoiceTokenResponse>("/voice/token", { channelId, ...(viewer && { viewer: true }) });
