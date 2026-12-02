import type { FormEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Play, Plus, Search } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { SpotifyIcon, YouTubeIcon } from "./SourceIcons.js";

/** A pasted track link searches the service it belongs to. */
function linkSource(input: string): "spotify" | "youtube" | null {
  if (/youtube\.com\/|youtu\.be\//.test(input)) return "youtube";
  if (/open\.spotify\.com\/track\//.test(input)) return "spotify";
  return null;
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

  return (
    <div className="music-search">
      <div className="music-search-source-tabs">
        <button
          className={`music-source-tab ${spotify.source === "spotify" ? "active" : ""}`}
          onClick={() => spotify.setSource("spotify")}
        >
          <SpotifyIcon size={16} />
          Spotify
        </button>
        <button
          className={`music-source-tab ${spotify.source === "youtube" ? "active" : ""}`}
          onClick={() => spotify.setSource("youtube")}
        >
          <YouTubeIcon size={16} />
          YouTube
        </button>
      </div>
      <form onSubmit={handleSubmit} className="music-search-form">
        <Search size={14} className="music-search-icon" />
        <input
          type="text"
          placeholder="Search..."
          value={spotify.input}
          onChange={(e) => spotify.setInput(e.target.value)}
          className="music-search-input"
        />
      </form>
      {(spotify.loading || youtube.loading) && <div className="music-search-loading">Searching...</div>}
      {youtube.error && <div className="music-search-loading" style={{ color: "#ff6b6b" }}>{youtube.error}</div>}
      <div className="music-search-results">
        {spotify.source === "spotify"
          ? spotify.results.map((track) => {
              const art = track.album.images[track.album.images.length - 1];
              return (
                <div key={track.uri} className="music-search-item">
                  {art && <img src={art.url} alt="" className="music-search-item-art" crossOrigin="anonymous" />}
                  <div className="music-search-item-info">
                    <span className="music-search-item-name">{track.name}</span>
                    <span className="music-search-item-artist">{track.artists.map((a) => a.name).join(", ")}</span>
                  </div>
                  <div className="music-search-item-actions">
                    <button className="music-search-item-play" onClick={() => spotify.play(track.uri)} title="Play now">
                      <Play size={14} />
                    </button>
                    <button className="music-search-item-add" onClick={() => spotify.addToQueue(track)} title="Add to queue">
                      <Plus size={14} />
                    </button>
                  </div>
                </div>
              );
            })
          : youtube.results.map((track) => (
              <div key={track.id} className="music-search-item">
                {track.thumbnail && <img src={track.thumbnail} alt="" className="music-search-item-art" crossOrigin="anonymous" />}
                <div className="music-search-item-info">
                  <span className="music-search-item-name">{track.title}</span>
                  <span className="music-search-item-artist">{track.channel}</span>
                </div>
                <div className="music-search-item-actions">
                  <button className="music-search-item-play" onClick={() => spotify.play(track.id, "youtube")} title="Play now">
                    <Play size={14} />
                  </button>
                  <button className="music-search-item-add" onClick={() => youtube.addToQueue(track)} title="Add to queue">
                    <Plus size={14} />
                  </button>
                </div>
              </div>
            ))}
      </div>
    </div>
  );
}
