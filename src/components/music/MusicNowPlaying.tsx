import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Pause, Play, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useMusicStore } from "@/stores/music/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { Appear, Button, IconButton, Slider, Spinner, Toggle } from "@/components/ui/index.js";
import type { MusicCurrent } from "@/types/shared.js";
import { YouTubeIcon } from "./SourceIcons.js";
import { artAt, fileQuality, formatTime, musicCredits, opusReason, sentence, streamLabel } from "./format.js";
import { useRoomPosition } from "./useNowPlaying.js";

/**
 * What you hear, quietly: "Opus 256", "Lossless", a lossy original's "MP3 320", or YouTube. When you
 * chose lossless and hear Opus, a few words say why. The original file's own figures are its title.
 */
function QualityLine({ current }: { current: MusicCurrent }) {
  const { playback, retryLossless } = useMusicStore(useShallow((s) => ({ playback: s.playback, retryLossless: s.retryLossless })));
  const { entry } = current;
  if (entry.source === "youtube") {
    return <span className="music-track-source"><YouTubeIcon size={12} />YouTube</span>;
  }
  const label = streamLabel(playback);
  if (!label) return null;
  const why = opusReason(playback);
  const file = fileQuality(entry.quality);
  return (
    <span className="music-track-source" title={file ? `The file: ${file}` : undefined}>
      {why ? `${label} · ${why}` : label}
      {playback.reason === "connection" && (
        <button type="button" className="music-track-action" onClick={retryLossless}>Try lossless</button>
      )}
    </span>
  );
}

/** An admin's way to have a YouTube song's album brought into the library. */
function AskForAlbum({ entryId }: { entryId: string }) {
  const { requested, requestAlbum } = useMusicStore(useShallow((s) => ({ requested: s.requested[entryId], requestAlbum: s.requestAlbum })));
  const [asking, setAsking] = useState(false);
  if (requested) return <p className="music-request-answer">{requested}</p>;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="music-request"
      loading={asking}
      onClick={() => {
        setAsking(true);
        void requestAlbum(entryId).finally(() => setAsking(false));
      }}
    >
      Ask for this album
    </Button>
  );
}

function useIsAdmin(): boolean {
  return useChatStore((s) => {
    const me = useAuthStore.getState().user?.id;
    const role = s.members.find((m) => m.userId === me)?.role;
    return role === "owner" || role === "admin";
  });
}

/**
 * Where the track is, and the slider to move it: the room's position, read four times a second
 * while it plays, or where it is being dragged to. Only this re-renders as the track plays, not the
 * rest of the player.
 */
function MusicPosition({ current }: { current: MusicCurrent }) {
  const position = useRoomPosition(current);
  const [scrub, setScrub] = useState<number | null>(null);
  const seek = useMusicStore((s) => s.seek);
  const { entry, loading } = current;
  const shown = scrub ?? position;
  return (
    <div className="music-progress">
      <Slider
        aria-label="Position"
        min={0}
        max={Math.max(entry.durationMs, 1)}
        step={1000}
        value={shown}
        disabled={loading}
        formatValue={formatTime}
        onChange={setScrub}
        onCommit={(ms) => {
          setScrub(null);
          void seek(ms);
        }}
      />
      <div className="music-progress-times">
        {loading ? (
          <span className="music-progress-time music-loading">
            <Spinner size={12} />{entry.source === "youtube" ? "Getting it from YouTube" : "Getting it ready"}
          </span>
        ) : (
          <span className="music-progress-time">{formatTime(shown)}</span>
        )}
        <span className="music-progress-time">{formatTime(entry.durationMs)}</span>
      </div>
    </div>
  );
}

export function MusicNowPlaying({ current }: { current: MusicCurrent }) {
  const { volume, setVolume, lossless, setLossless, play, pause, skip, notice, requests } = useMusicStore(useShallow((s) => ({
    volume: s.volume, setVolume: s.setVolume, lossless: s.lossless, setLossless: s.setLossless,
    play: s.play, pause: s.pause, skip: s.skip, notice: s.room?.notice, requests: s.room?.requests ?? false,
  })));
  const admin = useIsAdmin();
  const me = useAuthStore((s) => s.user?.id);
  const { entry, loading } = current;
  const paused = current.startedAt === null;
  const muted = volume === 0;
  // The next track slides in from the right as it starts (forward), cover and words together; the
  // track the tab opens on just shows.
  const [track, setTrack] = useState({ id: entry.id, changed: false });
  if (track.id !== entry.id) setTrack({ id: entry.id, changed: true });
  const next = track.changed || undefined;

  return (
    <div className="music-now-playing" data-state={loading ? "loading" : paused ? "paused" : "playing"}>
      {entry.art
        ? <img key={entry.id} src={artAt(entry.art, 300)} alt="" className="music-art" data-source={entry.source} data-next={next} />
        : <span key={entry.id} className="music-art music-art-empty" aria-hidden="true" data-next={next} />}

      <div key={entry.id} className="music-track-info" data-next={next}>
        <span className="music-track-name">{entry.title}</span>
        <span className="music-track-artist">{entry.album ? `${entry.artist} · ${entry.album}` : entry.artist}</span>
        <span className="music-track-credits">{sentence(musicCredits(current, me))}</span>
        <QualityLine current={current} />
      </div>

      <Appear show={!!notice}>{notice && <p className="music-notice ui-drop" role="status">{notice.text}</p>}</Appear>

      <MusicPosition current={current} />

      <div className="music-controls">
        <div className="music-control-buttons">
          <IconButton
            size="lg"
            variant="secondary"
            label={paused ? "Play" : "Pause"}
            icon={paused ? <Play /> : <Pause />}
            disabled={loading}
            onClick={() => void (paused ? play() : pause())}
          />
          <IconButton size="lg" label="Skip" icon={<SkipForward />} onClick={() => void skip()} />
        </div>
        <label className="music-lossless">
          Lossless
          <Toggle checked={lossless} onChange={setLossless} aria-label="Lossless" />
        </label>
        <div className="music-volume">
          <IconButton
            size="sm"
            label={muted ? "Unmute music" : "Mute music"}
            icon={muted ? <VolumeX /> : <Volume2 />}
            onClick={() => setVolume(muted ? 0.5 : 0)}
          />
          {/* Perceived loudness is roughly quadratic, so the slider maps to volume squared. */}
          <Slider
            className="music-volume-slider"
            aria-label="Music volume"
            value={Math.round(Math.sqrt(volume) * 100)}
            onChange={(v) => setVolume((v / 100) ** 2)}
            formatValue={(v) => `${v}%`}
          />
        </div>
      </div>

      {admin && requests && entry.source === "youtube" && <AskForAlbum entryId={entry.id} />}
    </div>
  );
}
