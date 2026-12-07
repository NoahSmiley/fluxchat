import { useEffect, useState } from "react";
import { useMusicStore } from "@/stores/music/index.js";
import { serverNow } from "@/stores/music/clock.js";
import { roomPosition } from "@/stores/music/sync.js";
import type { MusicCurrent } from "@/types/shared.js";

/** The room's current track, or null. */
export function useNowPlaying(): MusicCurrent | null {
  return useMusicStore((s) => s.room?.current ?? null);
}

function positionOf(current: MusicCurrent | null): number {
  if (!current) return 0;
  const position = roomPosition(current, serverNow()) ?? current.pausedAt ?? 0;
  return Math.max(0, Math.min(position, current.entry.durationMs));
}

/** Where the room is in the current track, read four times a second while it plays. */
export function useRoomPosition(current: MusicCurrent | null): number {
  const [position, setPosition] = useState(() => positionOf(current));
  useEffect(() => {
    setPosition(positionOf(current));
    if (!current || current.startedAt === null) return;
    const timer = setInterval(() => setPosition(positionOf(current)), 250);
    return () => clearInterval(timer);
  }, [current]);
  return position;
}
