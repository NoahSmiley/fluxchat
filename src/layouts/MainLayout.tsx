import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore, teardownChatEvents } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { gateway } from "@/lib/ws.js";
import { GAME_CHANNEL_MAP } from "@/lib/gameChannels.js";
import { requestNotificationPermission } from "@/lib/notifications.js";
import { useKeybindListener } from "@/hooks/useKeybindListener.js";
import { useIdleDetection } from "@/hooks/useIdleDetection.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { ChannelSidebar } from "@/components/sidebar/ChannelSidebar.js";
import { ChatView } from "@/components/chat/ChatView.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { VoiceChannelView } from "@/components/voice/VoiceChannelView.js";
import { RoomToasts } from "@/components/voice/RoomToasts.js";
import { PinnedStreamFloating } from "@/components/voice/PinnedStreamFloating.js";

const SettingsModal = lazy(() => import("@/components/SettingsModal.js").then((m) => ({ default: m.SettingsModal })));

const SERVER_RAIL_PX = 64;
const SERVER_BAR_PX = 48;
const CHANNEL_SIDEBAR_DEFAULT_PX = 240;
const CHANNEL_SIDEBAR_MIN_PX = 200;
const CHANNEL_SIDEBAR_MAX_PX = 480;

interface GridLayout {
  grid: CSSProperties;
  server: CSSProperties;
  channels: CSSProperties;
  main: CSSProperties;
}

/** Places the server rail (or bar, when on top/bottom), the channel sidebar and the main view. */
function gridLayout(position: SidebarPosition, withChannels: boolean, channelsWidth: number): GridLayout {
  const channelsCol = withChannels ? `${channelsWidth}px ` : "";
  if (position === "top" || position === "bottom") {
    const [serverRow, contentRow] = position === "top" ? [1, 2] : [2, 1];
    return {
      grid: {
        gridTemplateColumns: withChannels ? `${channelsWidth}px 1fr` : "1fr",
        gridTemplateRows: position === "top" ? `${SERVER_BAR_PX}px 1fr` : `1fr ${SERVER_BAR_PX}px`,
      },
      server: { gridRow: serverRow, gridColumn: "1 / -1" },
      channels: withChannels ? { gridRow: contentRow, order: 1 } : {},
      main: withChannels ? { gridRow: contentRow, order: 2 } : { gridRow: contentRow, gridColumn: "1 / -1" },
    };
  }
  if (position === "right") {
    return {
      grid: { gridTemplateColumns: `${channelsCol}1fr ${SERVER_RAIL_PX}px`, gridTemplateRows: "1fr" },
      server: { order: withChannels ? 3 : 2 },
      channels: { order: 1 },
      main: { order: withChannels ? 2 : 1 },
    };
  }
  return {
    grid: { gridTemplateColumns: `${SERVER_RAIL_PX}px ${channelsCol}1fr`, gridTemplateRows: "1fr" },
    server: { order: 1 },
    channels: { order: 2 },
    main: { order: withChannels ? 3 : 2 },
  };
}

function ResizeHandle({ onResize }: { onResize: (delta: number) => void }) {
  const lastX = useRef(0);

  function startDrag(e: React.MouseEvent) {
    e.preventDefault();
    lastX.current = e.clientX;
    const onMove = (move: MouseEvent) => {
      onResize(move.clientX - lastX.current);
      lastX.current = move.clientX;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  return <div className="resize-handle" onMouseDown={startDrag} />;
}

/** While in voice but looking elsewhere, keep the pinned (or first) screen share visible. */
function FloatingStream({ viewingVoice }: { viewingVoice: boolean }) {
  const { screenSharers, pinnedScreenShare, connectedChannelId } = useVoiceStore(useShallow((s) => ({
    screenSharers: s.screenSharers, pinnedScreenShare: s.pinnedScreenShare, connectedChannelId: s.connectedChannelId,
  })));
  const pinnedId = pinnedScreenShare ?? screenSharers[0]?.participantId;
  const sharer = screenSharers.find((s) => s.participantId === pinnedId);
  if (viewingVoice || !connectedChannelId || !sharer) return null;

  return (
    <PinnedStreamFloating
      participantId={sharer.participantId}
      username={sharer.username}
      onGoToStreams={() => useChatStore.getState().selectChannel(connectedChannelId)}
    />
  );
}

function MainView({ showingDMs }: { showingDMs: boolean }) {
  const activeDMChannelId = useDMStore((s) => s.activeDMChannelId);
  const { activeServerId, activeChannelId, activeGameId, activeChannelType } = useChatStore(useShallow((s) => ({
    activeServerId: s.activeServerId,
    activeChannelId: s.activeChannelId,
    activeGameId: s.activeGameId,
    activeChannelType: s.channels.find((c) => c.id === s.activeChannelId)?.type,
  })));

  if (showingDMs) {
    if (activeDMChannelId) return <DMChatView />;
    return (
      <div className="empty-state">
        <h2>Direct Messages</h2>
        <p>Select a conversation or start a new one</p>
      </div>
    );
  }
  const game = activeGameId ? GAME_CHANNEL_MAP.get(activeGameId) : undefined;
  if (game) return <Suspense fallback={null}><game.component /></Suspense>;
  if (activeChannelId) return activeChannelType === "voice" ? <VoiceChannelView /> : <ChatView />;
  return <div className="empty-state">{!activeServerId && <p>Loading...</p>}</div>;
}

export function MainLayout() {
  useKeybindListener();
  useIdleDetection();
  const { loadServers, selectServer, servers, activeServerId, viewingVoice } = useChatStore(useShallow((s) => ({
    loadServers: s.loadServers,
    selectServer: s.selectServer,
    servers: s.servers,
    activeServerId: s.activeServerId,
    viewingVoice: s.channels.find((c) => c.id === s.activeChannelId)?.type === "voice",
  })));
  const showingDMs = useDMStore((s) => s.showingDMs);
  const sidebarPosition = useUIStore((s) => s.sidebarPosition);
  const [sidebarWidth, setSidebarWidth] = useState(CHANNEL_SIDEBAR_DEFAULT_PX);

  useEffect(() => {
    gateway.connect();
    loadServers();
    requestNotificationPermission();
    return () => {
      teardownChatEvents();
      gateway.disconnect();
    };
  }, [loadServers]);

  // Flux is used with a single server; open it as soon as it's known.
  useEffect(() => {
    if (servers.length === 1 && !activeServerId && !showingDMs) selectServer(servers[0].id);
  }, [servers, activeServerId, showingDMs, selectServer]);

  const showChannelSidebar = !showingDMs && !!activeServerId;
  const layout = gridLayout(sidebarPosition, showChannelSidebar, sidebarWidth);

  return (
    <div className={`app-layout sidebar-${sidebarPosition}`} style={layout.grid}>
      <div className="server-sidebar-cell" style={layout.server}>
        <ServerSidebar />
      </div>

      {showChannelSidebar && (
        <div className="sidebar-resizable" style={layout.channels}>
          <ChannelSidebar />
          <ResizeHandle
            onResize={(delta) => setSidebarWidth((w) => Math.max(CHANNEL_SIDEBAR_MIN_PX, Math.min(CHANNEL_SIDEBAR_MAX_PX, w + delta)))}
          />
        </div>
      )}

      <main className="main-content" style={layout.main}>
        <MainView showingDMs={showingDMs} />
      </main>

      <Suspense fallback={null}><SettingsModal /></Suspense>
      <RoomToasts />
      <FloatingStream viewingVoice={!showingDMs && viewingVoice} />
    </div>
  );
}
