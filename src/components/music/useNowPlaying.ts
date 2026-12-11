import { useMusicStore } from "@/stores/music/index.js";
import type { MusicCurrent } from "@/types/shared.js";

/** The room's current track, or null. */
export function useNowPlaying(): MusicCurrent | null {
  return useMusicStore((s) => s.room?.current ?? null);
}
