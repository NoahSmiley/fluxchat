import { request } from "./base.js";

// ── Voice ──

export interface VoiceTokenResponse {
  token: string;
  url: string;
  screenToken: string | null;
  screenUrl: string | null;
}

/** `viewer` tokens join as a separate, subscribe-only identity (used by pop-out windows). */
export async function getVoiceToken(channelId: string, { viewer = false } = {}) {
  return request<VoiceTokenResponse>("/voice/token", {
    method: "POST",
    body: JSON.stringify({ channelId, ...(viewer && { viewer: true }) }),
  });
}
