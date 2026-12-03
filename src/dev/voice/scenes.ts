import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { useAuthStore } from "@/stores/auth.js";
import type { ScreenShareInfo } from "@/stores/voice/types.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { streamIdentity } from "@/stores/voice/stream-identity.js";
import { applyStreamScene, type StreamScene } from "./streamFixture.js";
import {
  CHANNEL, LOCAL_ID, PLAYER_STATE, QUEUE, SEARCH_RESULTS, SERVER_ID, SESSION, displayName, fakeRoom, members, people,
} from "./fixtureData.js";

/**
 * Puts the real stores into a scene's state, with every action that would reach the server or the
 * voice engine replaced by a local one. Read from the URL: ?scene=call&n=5&share=tim,ada&self=1;
 * the native stream with ?stream=picker|permission|live|fallback|ended (live: our own share is
 * the native stream, so share=noah shows its local preview) and ?layers=1 (streams with layers).
 */

export type SceneName =
  | "call" | "join" | "joining" | "join-error" | "music" | "music-start" | "music-unlinked" | "sounds"
  | "soundboard-settings" | "popout" | "popout-waiting";

export interface Scene {
  name: SceneName;
  n: number;
  sharers: string[];
  muted: boolean;
  deafened: boolean;
  lobby: boolean;
  /** A jam session track playing, shown under the call grid. */
  nowPlaying: boolean;
  quality: "good" | "poor";
  /** The native stream: the Go Live picker, its permission help, or our own stream live. */
  stream: StreamScene;
}

const STREAM_SCENES: readonly StreamScene[] = ["picker", "permission", "live", "fallback", "ended"];

export function readScene(): Scene {
  const q = new URLSearchParams(location.search);
  const stream = q.get("stream") as StreamScene;
  return {
    stream: STREAM_SCENES.includes(stream) ? stream : null,
    name: (q.get("scene") as SceneName) ?? "call",
    n: Number(q.get("n") ?? 5),
    sharers: (q.get("share") ?? "").split(",").filter(Boolean),
    muted: q.get("muted") === "1",
    deafened: q.get("deafened") === "1",
    lobby: q.get("lobby") === "1",
    nowPlaying: q.get("np") === "1",
    quality: q.get("quality") === "poor" ? "poor" : "good",
  };
}

const noop = () => {};
const asyncNoop = async () => {};

export function applyScene(scene: Scene) {
  const { users, connecting } = people(scene.n);
  const connected = !["join", "joining", "join-error"].includes(scene.name);
  // Our own share is the desktop app's native stream when the scene streams (`?stream=live`).
  const nativeSelf = scene.stream === "live" || scene.stream === "fallback";
  const sharers: ScreenShareInfo[] = scene.sharers.map((id) => ({
    participantId: id,
    identity: id === LOCAL_ID && nativeSelf ? streamIdentity(id) : id,
    username: displayName(id),
  }));
  applyStreamScene(scene.stream);
  const room = fakeRoom(scene.sharers, scene.quality);

  useAuthStore.setState({ user: { id: LOCAL_ID, username: LOCAL_ID } as never });
  useChatStore.setState({
    channels: [CHANNEL],
    activeChannelId: CHANNEL.id,
    activeServerId: SERVER_ID,
    members: members(),
    customEmojis: [],
  });

  const local = users.find((u) => u.userId === LOCAL_ID);
  if (local) {
    local.isMuted = scene.muted || scene.deafened;
    local.isDeafened = scene.deafened;
  }

  useVoiceStore.setState({
    room: connected ? room : null,
    screenRoom: connected ? room : null,
    connectedChannelId: connected ? CHANNEL.id : null,
    localIdentity: connected ? LOCAL_ID : null,
    connecting: scene.name === "joining",
    connectionError: scene.name === "join-error" ? "Could not reach the voice server. Check your connection and try again." : null,
    isMuted: scene.muted || scene.deafened,
    isDeafened: scene.deafened,
    participants: connected ? users : [],
    channelParticipants: {
      [CHANNEL.id]: [...users, ...connecting.map((id) => ({ userId: id, username: displayName(id) }))]
        .filter((u) => connected || u.userId !== LOCAL_ID)
        .map((u) => ({ userId: u.userId, username: u.username })),
    },
    participantVolumes: { ada: 0.6 },
    isScreenSharing: scene.sharers.includes(LOCAL_ID),
    screenSharers: connected ? sharers : [],
    pinnedScreenShare: connected ? (sharers[0]?.participantId ?? null) : null,
    lobbyMusicPlaying: scene.lobby,
    lobbyMusicVolume: 0.15,
    floatingDismissed: false,

    joinVoiceChannel: async () => {
      useVoiceStore.setState({ connecting: true });
    },
    leaveVoiceChannel: noop,
    toggleMute: () => useVoiceStore.setState((s) => ({ isMuted: !s.isMuted })),
    toggleDeafen: () => useVoiceStore.setState((s) => ({ isDeafened: !s.isDeafened, isMuted: !s.isDeafened ? true : s.isMuted })),
    setMuted: (muted) => useVoiceStore.setState({ isMuted: muted }),
    // As in the desktop app: the Go Live picker.
    toggleScreenShare: async () => useGoLiveStore.getState().openPicker(),
    setParticipantVolume: (id, volume) => useVoiceStore.setState((s) => ({ participantVolumes: { ...s.participantVolumes, [id]: volume } })),
    setScreenShareQuality: (screenShareQuality) => useVoiceStore.setState({ screenShareQuality }),
    setLobbyMusicVolume: (lobbyMusicVolume) => useVoiceStore.setState({ lobbyMusicVolume }),
    stopLobbyMusicAction: () => useVoiceStore.setState({ lobbyMusicPlaying: false }),
    updateAudioSetting: noop,
    setNoiseModel: noop,
    applyBitrate: noop,
  });

  const musicLive = scene.name === "music" || scene.name === "call";
  useSpotifyStore.setState({
    account: scene.name === "music-unlinked" ? null : { linked: true },
    session: musicLive ? SESSION : null,
    isHost: true,
    playerState: scene.name === "music" || scene.nowPlaying ? PLAYER_STATE : null,
    queue: musicLive ? QUEUE : [],
    volume: 0.36,
    searchInput: scene.name === "music" ? "northern lights" : "",
    searchResults: scene.name === "music" ? SEARCH_RESULTS : [],
    searchSource: "spotify",
    loadSession: asyncNoop,
    leaveSession: noop,
    startSession: asyncNoop,
    endSession: asyncNoop,
    play: asyncNoop,
    pause: asyncNoop,
    skip: asyncNoop,
    seek: asyncNoop,
    setVolume: (volume) => useSpotifyStore.setState({ volume }),
    searchTracks: asyncNoop,
    addTrackToQueue: asyncNoop,
    removeFromQueue: asyncNoop,
  });
  useYouTubeStore.setState({ youtubeTrack: null, searchYouTube: asyncNoop, addYouTubeToQueue: asyncNoop } as never);
}
