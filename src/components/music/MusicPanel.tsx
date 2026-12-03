import { useShallow } from "zustand/react/shallow";
import { LogOut, Music } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useUIStore } from "@/stores/ui.js";
import { Button } from "@/components/ui/index.js";
import { MusicNowPlaying } from "./MusicNowPlaying.js";
import { MusicSearch } from "./MusicSearch.js";
import { MusicQueue } from "./MusicQueue.js";
import { useNowPlaying } from "./useNowPlaying.js";

/** The jam session: what is playing beside search and the queue. */
export function MusicPanel({ voiceChannelId }: { voiceChannelId: string }) {
  const { linked, session, isHost, startSession, endSession } = useSpotifyStore(useShallow((s) => ({
    linked: !!s.account?.linked,
    session: s.session,
    isHost: s.isHost,
    startSession: s.startSession,
    endSession: s.endSession,
  })));
  const openSettings = useUIStore((s) => s.openSettings);
  const track = useNowPlaying();

  if (!linked) {
    return (
      <div className="music-panel">
        <div className="call-empty">
          <h2 className="call-empty-title">Listen together</h2>
          <p className="call-empty-text">Link your Spotify account in Settings to start a jam session in this room.</p>
          <Button variant="secondary" onClick={openSettings}>Open settings</Button>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="music-panel">
        <div className="call-empty">
          <h2 className="call-empty-title">Listen together</h2>
          <p className="call-empty-text">Start a jam session to play music for everyone in this room.</p>
          <Button variant="primary" className="music-start" onClick={() => startSession(voiceChannelId)}>
            Start jam session
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="music-panel">
      <div className="music-layout">
        <section className="music-player" aria-label="Now playing">
          {track ? (
            <MusicNowPlaying track={track} />
          ) : (
            <div className="music-idle">
              <span className="music-art music-art-empty" aria-hidden="true"><Music /></span>
              <div className="music-track-info">
                <span className="music-track-name">Nothing playing</span>
                <span className="music-track-artist">Search for a track to start the session.</span>
              </div>
            </div>
          )}
          {isHost && (
            <Button variant="ghost" size="sm" icon={<LogOut />} className="music-end-session" onClick={endSession}>
              End session
            </Button>
          )}
        </section>
        <div className="music-browse">
          <MusicSearch />
          <MusicQueue hasTrack={!!track} />
        </div>
      </div>
    </div>
  );
}
