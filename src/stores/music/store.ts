import { create } from "zustand";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { callOutputLevel } from "@/stores/voice/output-level.js";
import type { LibraryTrack, RoomMusic, WSServerEvent, YouTubeVideo } from "@/types/shared.js";
import { measureClock } from "./clock.js";
import { RoomPlayer, type PlaybackStatus } from "./player.js";

const VOLUME_KEY = "flux-music-volume";
/** Whether this computer's listener chose lossless (Settings, and the switch in the player). */
const LOSSLESS_KEY = "flux-music-lossless";
/** Whether volume matching is off on this computer (Settings, Room music); on unless turned off. */
const MATCHING_KEY = "flux-music-matching";
/** Library results come as you type; YouTube's (seconds, and a process on the server) once you stop. */
const LIBRARY_DELAY_MS = 120;
const YOUTUBE_DELAY_MS = 700;
/** A library still being read, or not answering, is asked again this often, for this long. */
const LIBRARY_RETRY_MS = 2_000;
const LIBRARY_RETRY_FOR_MS = 60_000;

export interface MusicState {
  /** The voice room this computer is in. */
  channelId: string | null;
  room: RoomMusic | null;
  playback: PlaybackStatus;
  volume: number;
  /** CD-quality FLAC rather than Opus 256, while the room's upload allows it. */
  lossless: boolean;
  /** Every track at the same loudness, as the server measured it (crate::music::loudness). */
  matching: boolean;

  query: string;
  library: LibraryTrack[];
  /**
   * `off`: no library on this server; `loading`: the server is reading it for the first time;
   * `unavailable`: it couldn't be read.
   */
  libraryStatus: "ok" | "off" | "loading" | "unavailable";
  youtube: YouTubeVideo[];
  youtubeSearching: boolean;
  youtubeError: string | null;
  /** The query was a YouTube link. */
  fromLink: boolean;
  /** The last action the server turned down, in its words. */
  error: string | null;

  attach: (channelId: string) => void;
  detach: () => void;
  setQuery: (query: string) => void;
  /** Runs the YouTube search at once (Enter). */
  searchNow: () => void;
  add: (source: "library" | "youtube", id: string, playNow?: boolean) => Promise<void>;
  remove: (entryId: string) => Promise<void>;
  play: () => Promise<void>;
  pause: () => Promise<void>;
  skip: () => Promise<void>;
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => void;
  setLossless: (lossless: boolean) => void;
  setMatching: (matching: boolean) => void;
  retryLossless: () => void;
  /** What the player plays now, for measurements. */
  probe: () => ReturnType<RoomPlayer["probe"]>;
}

const IDLE: PlaybackStatus = { codec: null, lossless: false, bitrate: null, reason: null, buffering: false, matchDb: null };

function storedMatching(): boolean {
  try {
    return localStorage.getItem(MATCHING_KEY) !== "false";
  } catch {
    return true;
  }
}

function storedLossless(): boolean {
  try {
    return localStorage.getItem(LOSSLESS_KEY) === "true";
  } catch {
    return false;
  }
}

function storedVolume(): number {
  try {
    const stored = Number(localStorage.getItem(VOLUME_KEY));
    return localStorage.getItem(VOLUME_KEY) !== null && stored >= 0 && stored <= 1 ? stored : 0.5;
  } catch {
    return 0.5;
  }
}

let player: RoomPlayer | null = null;
/** Stops the player following the call's level (the output volume, a deafen). */
let stopFollowingLevel: (() => void) | null = null;
/** The clock is measured again every minute while in a room: clocks wander apart over hours. */
let clockTimer: ReturnType<typeof setInterval> | null = null;
let libraryTimer: ReturnType<typeof setTimeout> | null = null;
let youtubeTimer: ReturnType<typeof setTimeout> | null = null;
/** Answers to an older query are dropped. */
let searchSeq = 0;
let lastActivity = "";
let listening = false;

/** Our activity while the room's music plays for us: the track; otherwise nothing. */
function reportActivity(room: RoomMusic | null) {
  const current = room?.current;
  const playing = !!current && current.startedAt !== null && !current.loading;
  const key = playing ? `${current.entry.id}` : "";
  if (key === lastActivity) return;
  lastActivity = key;
  gateway.send({
    type: "update_activity",
    activity: playing
      ? {
        name: current.entry.title,
        activityType: "listening",
        artist: current.entry.artist,
        albumArt: current.entry.art,
        durationMs: current.entry.durationMs,
      }
      : null,
  });
}

export const useMusicStore = create<MusicState>()((set, get) => {
  function apply(room: RoomMusic) {
    const { room: before, query } = get();
    set({ room });
    // Another server's library now: what the last one found can't be added any more.
    if (before && before.server !== room.server && query.trim()) {
      set({ library: [] });
      get().setQuery(query);
    }
    player?.setState(room);
    reportActivity(room);
  }

  function onEvent(event: WSServerEvent) {
    if (event.type === "music_state" && event.channelId === get().channelId) apply(event.state);
  }

  async function control(action: "play" | "pause" | "skip" | "seek", positionMs?: number) {
    const { channelId, room } = get();
    if (!channelId) return;
    try {
      apply(await api.controlRoomMusic(channelId, { action, positionMs, entryId: room?.current?.entry.id }));
      set({ error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * The library's half of a search. One still being read, or not answering, is asked again by
   * itself every LIBRARY_RETRY_MS while the query stands, for up to LIBRARY_RETRY_FOR_MS.
   */
  async function searchLibrary(query: string, seq: number, since = Date.now()) {
    const { channelId } = get();
    if (!channelId) return;
    let status: MusicState["libraryStatus"];
    try {
      const found = await api.searchLibrary(channelId, query);
      status = found.status;
      if (seq === searchSeq) set({ library: found.tracks, libraryStatus: found.status });
    } catch (e) {
      dbg("music", "Library search failed", e);
      status = "unavailable";
      if (seq === searchSeq) set({ library: [], libraryStatus: "unavailable" });
    }
    const unanswered = status === "loading" || status === "unavailable";
    if (unanswered && seq === searchSeq && Date.now() - since < LIBRARY_RETRY_FOR_MS) {
      libraryTimer = setTimeout(() => void searchLibrary(query, seq, since), LIBRARY_RETRY_MS);
    }
  }

  async function searchYouTube(query: string, seq: number) {
    const { channelId } = get();
    if (!channelId) return;
    set({ youtubeSearching: true, youtubeError: null });
    try {
      const found = await api.searchYouTube(channelId, query);
      if (seq !== searchSeq) return;
      // Library copies of songs YouTube found join the library's results, once.
      const known = new Set(get().library.map((t) => t.id));
      set({
        youtube: found.videos,
        fromLink: found.fromLink,
        library: [...get().library, ...found.library.filter((t) => !known.has(t.id))],
      });
    } catch (e) {
      if (seq === searchSeq) set({ youtube: [], youtubeError: e instanceof Error ? e.message : String(e) });
    } finally {
      if (seq === searchSeq) set({ youtubeSearching: false });
    }
  }

  function clearSearchTimers() {
    if (libraryTimer) clearTimeout(libraryTimer);
    if (youtubeTimer) clearTimeout(youtubeTimer);
    libraryTimer = youtubeTimer = null;
  }

  return {
    channelId: null,
    room: null,
    playback: IDLE,
    volume: storedVolume(),
    lossless: storedLossless(),
    matching: storedMatching(),
    query: "",
    library: [],
    libraryStatus: "ok",
    youtube: [],
    youtubeSearching: false,
    youtubeError: null,
    fromLink: false,
    error: null,

    attach: (channelId) => {
      if (get().channelId === channelId) return;
      get().detach();
      if (!listening) {
        listening = true;
        gateway.on(onEvent);
      }
      set({ channelId, room: null, playback: IDLE, error: null });
      player = new RoomPlayer(channelId, (playback) => set({ playback }));
      player.setVolume(get().volume);
      player.setLossless(get().lossless);
      player.setMatching(get().matching);
      // The call's output volume is the master over the music; deafened, it is silent.
      void import("@/stores/voice/store.js").then(({ useVoiceStore }) => {
        if (get().channelId !== channelId) return;
        const follow = () => player?.setMaster(callOutputLevel(useVoiceStore.getState()));
        follow();
        stopFollowingLevel = useVoiceStore.subscribe(follow);
      });
      // The server sends the room's music with the join; this covers a join it saw earlier.
      void measureClock(true).then(() => api.getRoomMusic(channelId)).then((room) => {
        if (get().channelId === channelId && !get().room) apply(room);
      }).catch((e) => dbg("music", "Loading the room's music failed", e));
      clockTimer = setInterval(() => void measureClock(), 60_000);
    },

    detach: () => {
      player?.dispose();
      player = null;
      if (clockTimer) clearInterval(clockTimer);
      clockTimer = null;
      stopFollowingLevel?.();
      stopFollowingLevel = null;
      clearSearchTimers();
      searchSeq++;
      if (lastActivity) reportActivity(null);
      set({
        channelId: null, room: null, playback: IDLE, query: "", library: [], youtube: [], youtubeSearching: false,
        youtubeError: null, fromLink: false, error: null,
      });
    },

    setQuery: (query) => {
      set({ query });
      clearSearchTimers();
      const seq = ++searchSeq;
      const trimmed = query.trim();
      if (!trimmed) {
        set({ library: [], youtube: [], youtubeSearching: false, youtubeError: null, fromLink: false });
        return;
      }
      // YouTube's answer to the last query is gone at once, so nobody picks a video it no longer
      // fits; the library's (a tenth of a second away) stays until the new one comes.
      set({ youtube: [], youtubeSearching: true, youtubeError: null, fromLink: false });
      libraryTimer = setTimeout(() => void searchLibrary(trimmed, seq), LIBRARY_DELAY_MS);
      youtubeTimer = setTimeout(() => void searchYouTube(trimmed, seq), YOUTUBE_DELAY_MS);
    },

    searchNow: () => {
      const trimmed = get().query.trim();
      if (!trimmed || !youtubeTimer) return;
      clearTimeout(youtubeTimer);
      youtubeTimer = null;
      void searchYouTube(trimmed, searchSeq);
    },

    add: async (source, id, playNow = false) => {
      const { channelId } = get();
      if (!channelId) return;
      try {
        apply(await api.addToRoomQueue(channelId, { source, id, playNow }));
        set({ error: null });
      } catch (e) {
        set({ error: e instanceof Error ? e.message : String(e) });
      }
    },

    remove: async (entryId) => {
      const { channelId } = get();
      if (!channelId) return;
      try {
        apply(await api.removeFromRoomQueue(channelId, entryId));
      } catch (e) {
        dbg("music", "Removing from the queue failed", e);
      }
    },

    play: () => control("play"),
    pause: () => control("pause"),
    skip: () => control("skip"),
    seek: (positionMs) => control("seek", Math.round(positionMs)),

    setVolume: (volume) => {
      set({ volume });
      player?.setVolume(volume);
      try {
        localStorage.setItem(VOLUME_KEY, String(volume));
      } catch {
        // Kept for this session only.
      }
    },

    setLossless: (lossless) => {
      set({ lossless });
      player?.setLossless(lossless);
      try {
        localStorage.setItem(LOSSLESS_KEY, String(lossless));
      } catch {
        // Kept for this session only.
      }
    },

    setMatching: (matching) => {
      set({ matching });
      player?.setMatching(matching);
      try {
        localStorage.setItem(MATCHING_KEY, String(matching));
      } catch {
        // Kept for this session only.
      }
    },

    retryLossless: () => player?.retryLossless(),

    probe: () => player?.probe() ?? null,
  };
});
