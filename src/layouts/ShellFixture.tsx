import { useEffect, useLayoutEffect, useState } from "react";
import type { Channel, MemberWithUser, PresenceStatus } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useNotifStore } from "@/stores/notifications.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { clearSpeakingLevels, setSpeakingLevels } from "@/stores/voice/levels.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { ChannelSidebar } from "@/components/sidebar/ChannelSidebar.js";
import { DMSidebar } from "@/components/sidebar/DMSidebar.js";
import { RoomToasts } from "@/components/voice/RoomToasts.js";
import { VoiceStatusPanel } from "@/components/voice/VoiceStatusBar.js";
import { ROW_MOTION_MS } from "@/components/sidebar/JoinVoiceHelpers.js";
import type { ConnectionQuality } from "@/components/sidebar/useConnectionQuality.js";
import { UpdateToastView } from "@/components/UpdateToast.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { LoginPage } from "@/pages/LoginPage.js";
import { ToastPortal } from "./Toasts.js";
import { AppLayout, EmptyState } from "./MainLayout.js";

/*
 * Dev builds only, at /__shell: the real shell components (rail, channel sidebar, rooms, voice
 * panel, toasts, sign-in) rendered from fixture data, for states the live server rarely has.
 * Every action that would write to the server is replaced with a local one while it's open.
 *
 *   ?rail=left|top|right|bottom   rail position
 *   ?view=channels|dms|login      which screen
 *   ?quality=excellent|good|poor|lost&ms=24   the voice panel's reading (ms empty: not measured)
 *   ?voice=0                      not in voice
 *   ?toasts=1                     a knock, an invite and the update notice
 *   ?login=error|waiting          sign-in states
 *   ?live=1                       animate the speakers' levels
 */

const SERVER_ID = "fx-server";
const NOW = "2026-03-01T12:00:00Z";

const member = (userId: string, username: string, role: MemberWithUser["role"] = "member"): MemberWithUser => ({
  userId, serverId: SERVER_ID, role, joinedAt: NOW, username, image: null, ringStyle: "default", ringSpin: false,
  steamId: null, ringPatternSeed: null, bannerCss: null, bannerPatternSeed: null,
});

const MEMBERS: MemberWithUser[] = [
  member("u-noah", "noah", "owner"),
  member("u-tim", "Tim Smiley", "admin"),
  member("u-maya", "maya"),
  member("u-jordan", "jordan"),
  member("u-sam", "sam"),
  member("u-alex", "alexandria.vanderbilt"),
  member("u-priya", "priya"),
  member("u-dev", "dev"),
  member("u-lee", "lee"),
  member("u-kai", "kai"),
  member("u-riley", "riley"),
  member("u-casey", "casey"),
];

const STATUSES: Record<string, PresenceStatus> = {
  "u-noah": "online", "u-tim": "online", "u-maya": "online", "u-jordan": "idle", "u-sam": "dnd",
  "u-alex": "online", "u-priya": "online", "u-dev": "online", "u-lee": "idle", "u-kai": "online",
};

const channel = (id: string, name: string, type: Channel["type"], position: number, extra: Partial<Channel> = {}): Channel => ({
  id, serverId: SERVER_ID, name, type, bitrate: null, parentId: null, position, isRoom: false, creatorId: null,
  isLocked: false, createdAt: NOW, ...extra,
});

const CHANNELS: Channel[] = [
  channel("c-general", "general", "text", 0),
  channel("c-announce", "announcements", "text", 1),
  channel("c-clips", "clips", "text", 2),
  channel("c-offtopic", "off-topic", "text", 3),
  channel("c-long", "patch-notes-and-long-running-discussion", "text", 4),
  channel("k-games", "Games", "category", 5),
  channel("c-mc", "minecraft", "text", 0, { parentId: "k-games" }),
  channel("c-val", "valorant", "text", 1, { parentId: "k-games" }),
  channel("k-archive", "Archive", "category", 6),
  channel("c-old", "old-server", "text", 0, { parentId: "k-archive" }),
  channel("r-1", "Room 1", "voice", 0, { isRoom: true, creatorId: "u-noah" }),
  channel("r-late", "Late night", "voice", 1, { isRoom: true, creatorId: "u-sam", isLocked: true }),
  channel("r-study", "Study hall", "voice", 2, { isRoom: true, creatorId: "u-priya" }),
];

const p = (userId: string) => ({ userId, username: MEMBERS.find((m) => m.userId === userId)!.username });

const PARTICIPANTS = {
  "r-1": [p("u-noah"), p("u-maya"), p("u-tim"), p("u-jordan")],
  "r-late": [p("u-sam"), p("u-alex")],
  "r-study": [p("u-priya"), p("u-dev"), p("u-lee"), p("u-kai"), p("u-casey")],
};

function useQuery() {
  const [params] = useState(() => new URLSearchParams(window.location.search));
  return params;
}

/** Seeds the stores and swaps every server-writing action for a local one; restores both on leave. */
function useFixtureStores(params: URLSearchParams) {
  const rail = (params.get("rail") ?? "left") as SidebarPosition;
  const inVoice = params.get("voice") !== "0";
  const view = params.get("view") ?? "channels";
  const live = params.get("live") === "1";
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const before = {
      auth: useAuthStore.getState(), chat: useChatStore.getState(), voice: useVoiceStore.getState(),
      dm: useDMStore.getState(), notif: useNotifStore.getState(), rail: useUIStore.getState().sidebarPosition,
    };

    useAuthStore.setState({
      user: { id: "u-noah", email: "noah@example.com", username: "noah", ringStyle: "default", ringSpin: false },
      error: params.get("login") === "error" ? "Sign-in didn't finish. The browser window was closed before Athion answered." : null,
      ssoPolling: params.get("login") === "waiting",
      startSSO: async () => {},
      cancelSSO: () => useAuthStore.setState({ ssoPolling: false }),
      localSignIn: async () => {},
    });
    useChatStore.setState({
      servers: [{ id: SERVER_ID, name: "Athion", ownerId: "u-noah", inviteCode: "fx", createdAt: NOW, role: "owner" }],
      activeServerId: view === "dms" ? null : SERVER_ID,
      channels: view === "dms" ? [] : CHANNELS,
      activeChannelId: view === "dms" ? null : "c-general",
      members: MEMBERS,
      userStatuses: STATUSES,
      onlineUsers: new Set(Object.keys(STATUSES)),
      userActivities: {
        "u-maya": { name: "Teardrop", activityType: "listening", artist: "Massive Attack" },
        "u-tim": { name: "Minecraft", activityType: "playing" },
      },
      unreadChannels: new Set(["c-announce", "c-long", "c-val", "c-clips", "c-mc"]),
      mentionCounts: { "c-clips": 3, "c-mc": 12 },
      roomKnocks: params.get("toasts") ? [{ channelId: "r-1", userId: "u-sam", username: "sam", timestamp: 1 }] : [],
      roomInvites: params.get("toasts")
        ? [{ channelId: "r-study", channelName: "Study hall", inviterUsername: "priya", serverId: SERVER_ID, timestamp: 2 }]
        : [],
      selectChannel: async (id) => { useChatStore.setState({ activeChannelId: id }); },
      selectServer: async () => { useChatStore.setState({ activeServerId: SERVER_ID, channels: CHANNELS }); useDMStore.setState({ showingDMs: false }); },
      setMyStatus: (status) => useChatStore.setState((s) => ({ userStatuses: { ...s.userStatuses, "u-noah": status } })),
      dismissKnock: (t) => useChatStore.setState((s) => ({ roomKnocks: s.roomKnocks.filter((k) => k.timestamp !== t) })),
      dismissRoomInvite: (t) => useChatStore.setState((s) => ({ roomInvites: s.roomInvites.filter((i) => i.timestamp !== t) })),
    });
    useVoiceStore.setState({
      room: null,
      connectedChannelId: inVoice ? "r-1" : null,
      channelParticipants: inVoice ? PARTICIPANTS : { "r-late": PARTICIPANTS["r-late"], "r-study": PARTICIPANTS["r-study"] },
      participants: [
        { userId: "u-noah", username: "noah", isMuted: false, isDeafened: false },
        { userId: "u-maya", username: "maya", isMuted: false, isDeafened: false },
        { userId: "u-tim", username: "Tim Smiley", isMuted: true, isDeafened: false },
        { userId: "u-jordan", username: "jordan", isMuted: true, isDeafened: true },
      ],
      speakingUserIds: inVoice ? new Set(["u-maya", "u-noah"]) : new Set(),
      screenSharers: inVoice ? [{ participantId: "u-maya", identity: "u-maya-stream", username: "maya" }] : [],
      isMuted: false,
      isDeafened: false,
      joinVoiceChannel: async (id) => { useVoiceStore.setState({ connectedChannelId: id }); },
      leaveVoiceChannel: () => useVoiceStore.setState({ connectedChannelId: null, speakingUserIds: new Set() }),
      toggleMute: () => useVoiceStore.setState((s) => ({ isMuted: !s.isMuted })),
      toggleDeafen: () => useVoiceStore.setState((s) => ({ isDeafened: !s.isDeafened })),
    });
    useDMStore.setState({
      showingDMs: view === "dms",
      dmChannels: [
        { id: "d-tim", otherUser: { id: "u-tim", username: "Tim Smiley", image: null }, createdAt: NOW },
        { id: "d-maya", otherUser: { id: "u-maya", username: "maya", image: null }, createdAt: NOW },
        { id: "d-sam", otherUser: { id: "u-sam", username: "sam", image: null }, createdAt: NOW },
      ],
      activeDMChannelId: null,
      showDMs: () => useDMStore.setState({ showingDMs: true }),
      selectDM: async (id) => { useDMStore.setState({ activeDMChannelId: id }); },
      openDM: async () => {},
      loadDMChannels: async () => {},
    });
    useNotifStore.setState({ mutedChannels: { "c-offtopic": -1 }, mutedCategories: {} });
    useUIStore.setState({ sidebarPosition: rail });
    setReady(true);

    return () => {
      useAuthStore.setState(before.auth, true);
      useChatStore.setState(before.chat, true);
      useVoiceStore.setState(before.voice, true);
      useDMStore.setState(before.dm, true);
      useNotifStore.setState(before.notif, true);
      useUIStore.setState({ sidebarPosition: before.rail });
    };
  }, [params, rail, inVoice, view]);

  // Speakers: maya loud, noah quiet; with ?live=1 their levels move like speech.
  useEffect(() => {
    if (!inVoice) return;
    let t = 0;
    const tick = () => {
      t += 1;
      const wobble = live ? 0.5 + 0.5 * Math.sin(t / 3) * Math.sin(t / 7) : 0.5;
      setSpeakingLevels([["u-maya", 0.08 + 0.25 * wobble], ["u-noah", 0.03]]);
    };
    tick();
    const timer = live ? setInterval(tick, 50) : undefined;
    return () => {
      clearInterval(timer);
      clearSpeakingLevels();
    };
  }, [inVoice, live]);

  // For scripts: people joining and leaving rooms, to see the rows fold in and out.
  useEffect(() => {
    const setRoom = (roomId: string, update: (ids: string[]) => string[]) => useVoiceStore.setState((s) => {
      const ids = update((s.channelParticipants[roomId] ?? []).map((x) => x.userId));
      return { channelParticipants: { ...s.channelParticipants, [roomId]: ids.map(p) } };
    });
    const api = {
      join: (roomId: string, userId: string) => setRoom(roomId, (ids) => [...ids.filter((id) => id !== userId), userId]),
      leave: (roomId: string, userId: string) => setRoom(roomId, (ids) => ids.filter((id) => id !== userId)),
    };
    Object.assign(window, { __shellFixture: api });
    return () => { delete (window as { __shellFixture?: unknown }).__shellFixture; };
  }, []);

  return { ready, rail, view, inVoice };
}

function FixtureVoicePanel({ params }: { params: URLSearchParams }) {
  const voice = useVoiceStore();
  const ms = params.get("ms");
  const quality = (params.get("quality") ?? "excellent") as ConnectionQuality;
  const latencyMs = ms === "" ? null : Number(ms ?? 24);
  const reading = {
    quality,
    latencyMs,
    reconnecting: quality === "lost",
    detail: `Connection ${quality}${latencyMs !== null ? `, round trip ${latencyMs} ms` : ""}`,
  };
  return (
    <AnimatedList
      items={voice.connectedChannelId ? [{ key: "voice" }] : []}
      duration={ROW_MOTION_MS}
      renderItem={(item, state) => (
        <div key={item.key} className="fold-slot voice-panel-slot" data-state={state}>
          <div className="fold-slot-clip">
            <VoiceStatusPanel
              roomName={CHANNELS.find((c) => c.id === voice.connectedChannelId)?.name ?? "Room 1"}
              reading={reading}
              muted={voice.isMuted}
              deafened={voice.isDeafened}
              muteShortcut="Mod+Shift+M"
              deafenShortcut="Mod+Shift+D"
              onOpenRoom={() => useChatStore.setState({ activeChannelId: voice.connectedChannelId })}
              onMute={voice.toggleMute}
              onDeafen={voice.toggleDeafen}
              onDisconnect={voice.leaveVoiceChannel}
            />
          </div>
        </div>
      )}
    />
  );
}

function FixtureMain() {
  const showingDMs = useDMStore((s) => s.showingDMs);
  const activeDM = useDMStore((s) => s.dmChannels.find((d) => d.id === s.activeDMChannelId));
  const active = useChatStore((s) => s.channels.find((c) => c.id === s.activeChannelId));
  if (showingDMs) {
    return activeDM
      ? <EmptyState title={activeDM.otherUser.username}>The conversation renders here (owned by the chat view).</EmptyState>
      : <EmptyState title="Direct messages">Pick a conversation, or click someone on the rail to start one. Messages are end-to-end encrypted.</EmptyState>;
  }
  return <EmptyState title={active?.name ?? "Pick a channel"}>The chat or voice view renders here. This fixture shows the shell.</EmptyState>;
}

export default function ShellFixture() {
  const params = useQuery();
  const { ready, rail, view } = useFixtureStores(params);
  const [width, setWidth] = useState(248);
  const showingDMs = useDMStore((s) => s.showingDMs);
  if (!ready) return null;
  if (view === "login") return <LoginPage />;

  return (
    <AppLayout
      position={rail}
      rail={<ServerSidebar />}
      sidebar={showingDMs ? <DMSidebar /> : <ChannelSidebar />}
      voicePanel={<FixtureVoicePanel params={params} />}
      main={<FixtureMain />}
      sidebarWidth={width}
      onResizeSidebar={(d) => setWidth((w) => Math.max(216, Math.min(400, w + d)))}
    >
      <RoomToasts />
      {params.get("toasts") && (
        <ToastPortal>
          <UpdateToastView status="available" version="0.6.0" progress={0} onInstall={() => {}} onRelaunch={() => {}} onDismiss={() => {}} />
        </ToastPortal>
      )}
    </AppLayout>
  );
}
