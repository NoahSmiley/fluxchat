import type { FormEvent, ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Play, Plus, Search } from "lucide-react";
import { useMusicStore } from "@/stores/music/index.js";
import { Badge, IconButton, Input, Spinner } from "@/components/ui/index.js";
import { artAt, formatTime } from "./format.js";

/** One result: art, title, a detail line, and Play now / Add on hover. */
function ResultRow({ art, name, detail, mark, onPlay, onAdd }: {
  art: string | undefined;
  name: string;
  detail: string;
  mark?: ReactNode;
  onPlay: () => void;
  onAdd: () => void;
}) {
  return (
    <li className="music-row">
      {art ? <img src={artAt(art, 40)} alt="" className="music-row-art" /> : <span className="music-row-art" />}
      <div className="music-row-info">
        <span className="music-row-name">{name}</span>
        <span className="music-row-detail">{detail}</span>
      </div>
      {mark}
      <div className="music-row-actions">
        <IconButton size="sm" label={`Play ${name} now`} icon={<Play />} onClick={onPlay} />
        <IconButton size="sm" label={`Add ${name} to the queue`} icon={<Plus />} onClick={onAdd} />
      </div>
    </li>
  );
}

const joined = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");

/**
 * One search over the library and YouTube: the library's tracks first, marked when lossless, then
 * YouTube's videos. A video of a song the library has is answered by the library's row instead,
 * unless its link was pasted.
 */
export function MusicSearch() {
  const s = useMusicStore(useShallow((s) => ({
    query: s.query, setQuery: s.setQuery, searchNow: s.searchNow, add: s.add,
    library: s.library, libraryStatus: s.libraryStatus, youtube: s.youtube,
    youtubeSearching: s.youtubeSearching, youtubeError: s.youtubeError, error: s.error,
  })));
  const searched = s.query.trim().length > 0;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    s.searchNow();
  }

  return (
    <section className="music-search" aria-label="Search">
      <form onSubmit={handleSubmit} className="music-search-form">
        <Input
          className="music-search-input"
          icon={<Search />}
          placeholder="Search the library and YouTube, or paste a link"
          aria-label="Search for a track"
          value={s.query}
          onChange={(e) => s.setQuery(e.target.value)}
        />
      </form>
      {s.error && <div className="music-search-status music-search-error" role="alert">{s.error}</div>}

      {searched && s.libraryStatus !== "off" && (
        <div className="music-results" aria-label="In the library">
          <h3 className="music-section-label type-2xs music-search-label">In the library</h3>
          {s.libraryStatus === "loading" ? (
            <div className="music-search-status" role="status"><Spinner size={14} />Loading the library…</div>
          ) : s.libraryStatus === "unavailable" ? (
            <p className="music-search-status music-search-error">The library isn't answering</p>
          ) : s.library.length === 0 ? (
            <p className="music-search-status">Not in the library</p>
          ) : (
            <ul className="music-list">
              {s.library.map((track) => (
                <ResultRow
                  key={track.id}
                  art={track.art}
                  name={track.title}
                  detail={joined(track.artist, track.album, track.durationMs !== undefined && formatTime(track.durationMs))}
                  mark={track.quality.lossless && <Badge className="music-row-mark">Lossless</Badge>}
                  onPlay={() => void s.add("library", track.id, true)}
                  onAdd={() => void s.add("library", track.id)}
                />
              ))}
            </ul>
          )}
        </div>
      )}

      {searched && (
        <div className="music-results" aria-label="YouTube">
          <h3 className="music-section-label type-2xs music-search-label">YouTube</h3>
          {s.youtubeSearching && s.youtube.length === 0 ? (
            <div className="music-search-status" role="status"><Spinner size={14} />Searching YouTube</div>
          ) : s.youtubeError ? (
            <p className="music-search-status music-search-error" role="alert">{s.youtubeError}</p>
          ) : (
            <ul className="music-list">
              {s.youtube.map((video) => (
                <ResultRow
                  key={video.id}
                  art={video.thumbnail}
                  name={video.title}
                  detail={joined(video.channel, video.durationMs !== undefined && formatTime(video.durationMs))}
                  onPlay={() => void s.add("youtube", video.id, true)}
                  onAdd={() => void s.add("youtube", video.id)}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
