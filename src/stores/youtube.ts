import { create } from "zustand";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import type { YouTubeTrack } from "@/types/shared.js";
import { dbg } from "@/lib/debug.js";

export interface YouTubeTrackInfo {
  name: string;
  artist: string;
  imageUrl: string;
  durationMs: number;
}

interface YouTubeState {
  youtubeTrack: (YouTubeTrackInfo & { id: string }) | null;
  youtubeProgress: number;
  youtubeDuration: number;
  youtubePaused: boolean;
  youtubeSearchResults: YouTubeTrack[];
  searchLoading: boolean;
  searchError: string | null;

  searchYouTube: (query: string) => Promise<void>;
  addYouTubeToQueue: (track: YouTubeTrack) => Promise<void>;
  playYouTube: (videoId: string, trackInfo?: YouTubeTrackInfo) => void;
  resumeYouTube: () => void;
  pauseYouTube: () => void;
  seekYouTube: (ms: number) => void;
  stopYouTube: () => void;
  setYouTubeVolume: (vol: number) => void;
  updateYouTubeActivity: () => void;
}

/** YouTube audio streams through the backend into one shared element. */
let audio: HTMLAudioElement | null = null;

export const useYouTubeStore = create<YouTubeState>((set, get) => {
  function audioElement(): HTMLAudioElement {
    if (audio) return audio;
    const element = new Audio();
    element.crossOrigin = "anonymous"; // required under COEP credentialless
    element.addEventListener("timeupdate", () => set({ youtubeProgress: element.currentTime * 1000 }));
    element.addEventListener("loadedmetadata", () => set({ youtubeDuration: element.duration * 1000 }));
    element.addEventListener("ended", () => {
      set({ youtubePaused: true });
      import("./spotify/store.js").then((mod) => mod.useSpotifyStore.getState().skip());
    });
    audio = element;
    return element;
  }

  return {
    youtubeTrack: null,
    youtubeProgress: 0,
    youtubeDuration: 0,
    youtubePaused: true,
    youtubeSearchResults: [],
    searchLoading: false,
    searchError: null,

    searchYouTube: async (query) => {
      if (!query.trim()) {
        set({ youtubeSearchResults: [], searchError: null });
        return;
      }
      set({ searchLoading: true, searchError: null });
      try {
        const data = await api.searchYouTubeTracks(query);
        set({ youtubeSearchResults: data.tracks ?? [] });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        dbg("youtube", `search failed: ${message}`);
        set({ youtubeSearchResults: [], searchError: message });
      } finally {
        set({ searchLoading: false });
      }
    },

    addYouTubeToQueue: async (track) => {
      const { useSpotifyStore } = await import("./spotify/store.js");
      const { session } = useSpotifyStore.getState();
      if (!session) return;
      await api.addToQueue(session.id, {
        trackUri: track.id,
        trackName: track.title,
        trackArtist: track.channel,
        trackAlbum: track.channel,
        trackImageUrl: track.thumbnail,
        trackDurationMs: track.durationMs,
        source: "youtube",
      });
    },

    playYouTube: (videoId, trackInfo) => {
      import("./voice/store.js").then((mod) => mod.useVoiceStore.getState().stopLobbyMusicAction());
      const element = audioElement();
      import("./spotify/store.js").then((mod) => {
        const spotify = mod.useSpotifyStore.getState();
        spotify.player?.pause();
        mod.useSpotifyStore.setState({ playerState: null });
        element.volume = spotify.volume;
      });

      set({
        youtubeTrack: { id: videoId, ...(trackInfo ?? { name: videoId, artist: "YouTube", imageUrl: "", durationMs: 0 }) },
        youtubePaused: false,
      });
      element.src = api.getYouTubeAudioUrl(videoId);
      element.play().catch((e) => dbg("youtube", "play() failed", e));
      get().updateYouTubeActivity();
    },

    resumeYouTube: () => {
      audio?.play().catch((e) => dbg("youtube", "play() failed", e));
      set({ youtubePaused: false });
    },

    pauseYouTube: () => {
      audio?.pause();
      set({ youtubePaused: true });
    },

    seekYouTube: (ms) => {
      if (audio) audio.currentTime = ms / 1000;
    },

    stopYouTube: () => {
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      set({ youtubeTrack: null, youtubePaused: true, youtubeProgress: 0, youtubeDuration: 0 });
    },

    setYouTubeVolume: (vol) => {
      if (audio) audio.volume = vol;
    },

    updateYouTubeActivity: () => {
      const { youtubeTrack, youtubePaused, youtubeProgress } = get();
      if (!youtubeTrack || youtubePaused) return;
      gateway.send({
        type: "update_activity",
        activity: {
          name: youtubeTrack.name,
          activityType: "listening",
          artist: youtubeTrack.artist,
          albumArt: youtubeTrack.imageUrl || undefined,
          durationMs: youtubeTrack.durationMs,
          progressMs: Math.round(youtubeProgress),
        },
      });
    },
  };
});
