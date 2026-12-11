import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Pause, Play, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useMusicStore } from "@/stores/music/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { Appear, Button, IconButton, Slider, SlideSwap, Spinner, Toggle, type Side } from "@/components/ui/index.js";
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

/** The next track comes in from the right (forward) as the last one leaves to the left. */
const FORWARD = (): Side => "right";

/**
 * Fetches the cover of what plays next while this one plays: the server gets covers from the
 * library a moment after they're asked for, and this way a skip shows the next one with its
 * picture already in it.
 */
function usePreloadedCover(art: string | undefined) {
  useEffect(() => {
    const url = artAt(art, 300);
    if (url) new Image().src = url;
  }, [art]);
}

export function MusicNowPlaying({ current }: { current: MusicCurrent }) {
  const position = useRoomPosition(current);
  const [scrub, setScrub] = useState<number | null>(null);
  const { volume, setVolume, lossless, setLossless, seek, play, pause, skip, notice, requests, upNext } = useMusicStore(useShallow((s) => ({
    volume: s.volume, setVolume: s.setVolume, lossless: s.lossless, setLossless: s.setLossless, seek: s.seek,
    play: s.play, pause: s.pause, skip: s.skip, notice: s.room?.notice, requests: s.room?.requests ?? false,
    upNext: s.room?.queue[0]?.art,
  })));
  usePreloadedCover(upNext);
  const admin = useIsAdmin();
  const me = useAuthStore((s) => s.user?.id);
  const { entry, loading } = current;
  const paused = current.startedAt === null;
  const muted = volume === 0;
  const shown = scrub ?? position;

  return (
    <div className="music-now-playing" data-state={loading ? "loading" : paused ? "paused" : "playing"}>
      {/* One cover in one place. The next track's cover and words slide in from the right as a copy
          of the last ones slides out to the left over the same spot, lifted out of the flow
          (SlideSwap); the track the tab opens on just shows. Each track gets a cover of its own,
          so the one arriving never shows the last one's picture while its own loads. */}
      <SlideSwap swapKey={entry.id} from={FORWARD} className="music-track">
        {entry.art
          ? <img key={entry.id} src={artAt(entry.art, 300)} alt="" className="music-art" data-source={entry.source} />
          : <span className="music-art music-art-empty" aria-hidden="true" />}
        <div className="music-track-info">
          <span className="music-track-name">{entry.title}</span>
          <span className="music-track-artist">{entry.album ? `${entry.artist} · ${entry.album}` : entry.artist}</span>
          <span className="music-track-credits">{sentence(musicCredits(current, me))}</span>
          <QualityLine current={current} />
        </div>
      </SlideSwap>

      <Appear show={!!notice}>{notice && <p className="music-notice ui-drop" role="status">{notice.text}</p>}</Appear>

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
