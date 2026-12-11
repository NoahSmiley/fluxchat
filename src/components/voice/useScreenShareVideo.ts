import { useEffect, useState, type RefObject } from "react";
import type { RemoteTrackPublication, Room, Track } from "livekit-client";
import { verifiedFramesOf } from "@/lib/e2ee/verified-frames.js";
import { followVerifiedScreenShare } from "@/stores/voice/verified-screen-share.js";

/**
 * Keeps `videoRef` showing the screen share `identity` publishes (a member, or a member's
 * `<userId>-stream`), picking up its track once it arrives: only the watched stream is received
 * (stores/voice/subscriptions.ts), so this shows the stream you chose, wherever it shows (the
 * Streams tab, theatre mode, the floating player). Only a verified track is shown: its frames
 * decrypted under a current group key, from a member of the call's group
 * (stores/voice/verified-screen-share.ts). Returns the publication shown, for its stats.
 */
export function useScreenShareVideo(
  videoRef: RefObject<HTMLVideoElement | null>,
  room: Room | null,
  identity: string,
): RemoteTrackPublication | null {
  const [publication, setPublication] = useState<RemoteTrackPublication | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!room || !video) return;
    let shown: Track | undefined;
    const stop = followVerifiedScreenShare(room, identity, verifiedFramesOf(room), (next) => {
      const track = next?.track;
      if (track === shown) return;
      shown?.detach(video);
      track?.attach(video);
      shown = track;
      setPublication(next);
    });
    return () => {
      stop();
      shown?.detach(video);
      setPublication(null);
    };
  }, [videoRef, room, identity]);

  return publication;
}
