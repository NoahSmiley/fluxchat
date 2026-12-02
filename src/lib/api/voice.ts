import { post } from "./base.js";

export interface VoiceTokenResponse {
  token: string;
  url: string;
  screenToken: string | null;
  screenUrl: string | null;
}

export const getVoiceToken = (channelId: string) => post<VoiceTokenResponse>("/voice/token", { channelId });
