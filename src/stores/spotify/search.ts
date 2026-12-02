import * as api from "@/lib/api/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import type { MusicSource, SpotifyStore } from "./types.js";

export async function searchTracks(store: SpotifyStore, query: string) {
  if (!query.trim()) {
    store.setState({ searchResults: [] });
    return;
  }
  store.setState({ searchLoading: true });
  try {
    const data = await api.searchSpotifyTracks(query);
    store.setState({ searchResults: data?.tracks?.items ?? [] });
  } catch {
    store.setState({ searchResults: [] });
  } finally {
    store.setState({ searchLoading: false });
  }
}

/** Switches the search tab, running the current query there if that tab has no results yet. */
export function setSearchSource(store: SpotifyStore, source: MusicSource) {
  store.setState({ searchSource: source });
  const query = store.getState().searchInput.trim();
  if (!query) return;
  const youtube = useYouTubeStore.getState();
  if (source === "youtube" && youtube.youtubeSearchResults.length === 0) youtube.searchYouTube(query);
  else if (source === "spotify" && store.getState().searchResults.length === 0) void searchTracks(store, query);
}
