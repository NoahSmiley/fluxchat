import { VOICE_HOSTS } from "@/lib/voiceHosts.js";
import { get, post } from "./base.js";

export interface VoiceTokenResponse {
  /** The voice room (the channel): microphones only. */
  token: string;
  url: string;
  /** The screen room on the same server: screen share and its audio (null from older servers). */
  screenToken: string | null;
  screenUrl: string | null;
  /**
   * With `stream: true`: the desktop app's native stream publisher, `<userId>-stream` in the
   * screen room (docs/STREAMING.md). Absent otherwise, and from older servers.
   */
  streamToken?: string;
  /**
   * With `streamToken`: the server's upload streams may use in all, in kbps, shared by a stream's
   * copies (docs/STREAMING.md, "Upload"). Absent: no limit (or an older server).
   */
  streamUploadKbps?: number;
}

/**
 * `viewer` tokens join the screen room as a separate, subscribe-only identity (pop-out windows);
 * both pairs then point at the screen room. `stream` adds the native stream publisher's token.
 */
export const getVoiceToken = (channelId: string, { viewer = false, stream = false } = {}) =>
  post<VoiceTokenResponse>("/voice/token", {
    channelId, voiceHosts: VOICE_HOSTS, ...(viewer && { viewer: true }), ...(stream && { stream: true }),
  });

/** A server admins can choose for a job: calls (docs/ARCHITECTURE.md, "Voice servers") music or files. */
export interface ServerChoice {
  id: string;
  name: string;
  /** It answers right now. */
  up: boolean;
  /** Of the file servers, those that aren't main: how their live copy of it stands. */
  copy?: { standing: "current" | "catchingUp" | "otherVersion" | "away"; filesToCome: number };
}

/** The voice servers there are, the one used when nobody chose first. */
export const getVoiceServers = () => get<ServerChoice[]>("/voice/servers");
