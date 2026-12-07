// Types for player.js, the Spotify SDK's frame script, which the shell serves as it is (no build):
// what the web client's tests use of it.
import type { SpotifyPlayerState } from "../../src/stores/spotify/types.js";

export const SDK_URL: string;

/** A command the frame takes from the window (FrameCommand in src/stores/spotify/frame.ts). */
type Command =
  | { type: "connect"; id: number; volume: number }
  | { type: "disconnect" | "pause" | "resume" }
  | { type: "seek"; positionMs: number }
  | { type: "volume"; volume: number }
  | { type: "token"; id: number; token: string };

/** The command in a message from the window, or null for anything else. */
export function readCommand(data: unknown): Command | null;

/** The SDK's playback state, cut to what the window uses. */
export function stateForWindow(state: unknown): SpotifyPlayerState | null;

interface SdkPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener(event: string, callback: (data: unknown) => void): boolean;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
}

/** What start() uses of the frame's window. */
export interface FrameWindow {
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  addEventListener(type: "message", listener: (event: { source: unknown; data: unknown }) => void): void;
  document: {
    createElement(tag: "script"): { src: string; onerror: (() => void) | null };
    head: { append(node: unknown): void };
  };
  Spotify?: {
    Player: new (options: { name: string; volume: number; getOAuthToken: (callback: (token: string) => void) => void }) => SdkPlayer;
  };
  onSpotifyWebPlaybackSDKReady?: () => void;
}

/** Loads the SDK into `win`, a frame, and runs it for the window that embeds it. */
export function start(win: FrameWindow): void;
