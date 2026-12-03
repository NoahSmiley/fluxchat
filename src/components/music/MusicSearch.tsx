import type { FormEvent, ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Play, Plus, Search } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import type { MusicSource } from "@/stores/spotify/types.js";
import { IconButton, Input, SegmentedControl, Spinner } from "@/components/ui/index.js";
import { SpotifyIcon, YouTubeIcon } from "./SourceIcons.js";

/** A pasted track link searches the service it belongs to. */
function linkSource(input: string): MusicSource | null {
  if (/youtube\.com\/|youtu\.be\//.test(input)) return "youtube";
  if (/open\.spotify\.com\/track\//.test(input)) return "spotify";
  return null;
}

function ResultRow({ art, name, detail, onPlay, onAdd }: {
  art: string | undefined;
  name: string;
  detail: string;
  onPlay: () => void;
  onAdd: () => void;
}) {
  return (
    <li className="music-row">
      {art ? <img src={art} alt="" className="music-row-art" crossOrigin="anonymous" /> : <span className="music-row-art" />}
      <div className="music-row-info">
        <span className="music-row-name">{name}</span>
        <span className="music-row-detail">{detail}</span>
      </div>
      <div className="music-row-actions">
        <IconButton size="sm" label={`Play ${name} now`} icon={<Play />} onClick={onPlay} />
        <IconButton size="sm" label={`Add ${name} to the queue`} icon={<Plus />} onClick={onAdd} />
      </div>
    </li>
  );
}

export function MusicSearch() {
  const spotify = useSpotifyStore(useShallow((s) => ({
    source: s.searchSource,
    input: s.searchInput,
    loading: s.searchLoading,
    results: s.searchResults,
    setSource: s.setSearchSource,
    setInput: s.setSearchInput,
    search: s.searchTracks,
    play: s.play,
    addToQueue: s.addTrackToQueue,
  })));
  const youtube = useYouTubeStore(useShallow((s) => ({
    loading: s.searchLoading,
    error: s.searchError,
    results: s.youtubeSearchResults,
    search: s.searchYouTube,
    addToQueue: s.addYouTubeToQueue,
  })));

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const query = spotify.input.trim();
    if (!query) return;
    const fromLink = linkSource(query);
    if (fromLink && fromLink !== spotify.source) spotify.setSource(fromLink);
    if ((fromLink ?? spotify.source) === "youtube") youtube.search(query);
    else spotify.search(query);
  }

  let results: ReactNode[];
  if (spotify.source === "spotify") {
    results = spotify.results.map((track) => (
      <ResultRow
        key={track.uri}
        art={track.album.images[track.album.images.length - 1]?.url}
        name={track.name}
        detail={track.artists.map((a) => a.name).join(", ")}
        onPlay={() => spotify.play(track.uri)}
        onAdd={() => spotify.addToQueue(track)}
      />
    ));
  } else {
    results = youtube.results.map((track) => (
      <ResultRow
        key={track.id}
        art={track.thumbnail || undefined}
        name={track.title}
        detail={track.channel}
        onPlay={() => spotify.play(track.id, "youtube")}
        onAdd={() => youtube.addToQueue(track)}
      />
    ));
  }

  return (
    <section className="music-search" aria-label="Search">
      <form onSubmit={handleSubmit} className="music-search-form">
        <SegmentedControl<MusicSource>
          aria-label="Search on"
          size="md"
          value={spotify.source}
          onChange={spotify.setSource}
          options={[
            { value: "spotify", label: "Spotify", icon: <SpotifyIcon size={14} /> },
            { value: "youtube", label: "YouTube", icon: <YouTubeIcon size={14} /> },
          ]}
        />
        <Input
          className="music-search-input"
          icon={<Search />}
          placeholder={spotify.source === "youtube" ? "Search YouTube or paste a link" : "Search Spotify or paste a link"}
          aria-label="Search for a track"
          value={spotify.input}
          onChange={(e) => spotify.setInput(e.target.value)}
        />
      </form>
      {(spotify.loading || youtube.loading) && (
        <div className="music-search-status" role="status"><Spinner size={14} /> Searching</div>
      )}
      {youtube.error && <div className="music-search-status music-search-error" role="alert">{youtube.error}</div>}
      {results.length > 0 && (
        <>
          <h3 className="music-section-label type-2xs music-search-label">Results</h3>
          <ul className="music-list music-search-results" aria-label="Results">{results}</ul>
        </>
      )}
    </section>
  );
}
