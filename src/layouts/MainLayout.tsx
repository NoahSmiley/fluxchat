import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore, teardownChatEvents } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { gateway } from "@/lib/ws.js";
import { glide } from "@/lib/glide.js";
import { requestNotificationPermission } from "@/lib/notifications.js";
import { useKeybindListener } from "@/hooks/useKeybindListener.js";
import { useIdleDetection } from "@/hooks/useIdleDetection.js";
import { Spinner } from "@/components/ui/index.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { ChannelSidebar } from "@/components/sidebar/ChannelSidebar.js";
import { DMSidebar } from "@/components/sidebar/DMSidebar.js";
import { ChatView } from "@/components/chat/ChatView.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { VoiceChannelView } from "@/components/voice/VoiceChannelView.js";
import { VoiceStatusBar } from "@/components/voice/VoiceStatusBar.js";
import { RoomToasts } from "@/components/voice/RoomToasts.js";
import { PinnedStreamFloating } from "@/components/voice/PinnedStreamFloating.js";

const SettingsModal = lazy(() => import("@/components/SettingsModal.js").then((m) => ({ default: m.SettingsModal })));

const SIDEBAR_WIDTH_KEY = "flux-sidebar-width";
const SIDEBAR_DEFAULT_PX = 248;
const SIDEBAR_MIN_PX = 216;
const SIDEBAR_MAX_PX = 400;

const clampWidth = (px: number) => Math.round(Math.max(SIDEBAR_MIN_PX, Math.min(SIDEBAR_MAX_PX, px)));

function loadSidebarWidth(): number {
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return saved ? clampWidth(saved) : SIDEBAR_DEFAULT_PX;
  } catch {
    return SIDEBAR_DEFAULT_PX;
  }
}

/** The sidebar's width, dragged from its edge and remembered. */
function useSidebarWidth() {
  const [width, setWidth] = useState(loadSidebarWidth);
  const resize = (delta: number) => setWidth((w) => clampWidth(w + delta));
  const commit = () => setWidth((w) => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(w));
    } catch {
      // Not saved; the width still applies for this session.
    }
    return w;
  });
  return { width, resize, commit };
}

function ResizeHandle({ onResize, onCommit }: { onResize: (delta: number) => void; onCommit: () => void }) {
  const lastX = useRef(0);

  function startDrag(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    lastX.current = e.clientX;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    handle.dataset.dragging = "";
    const onMove = (move: PointerEvent) => {
      onResize(move.clientX - lastX.current);
      lastX.current = move.clientX;
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      delete handle.dataset.dragging;
      onCommit();
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }

  return <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" onPointerDown={startDrag} />;
}

/**
 * The window's grid: the rail (down the left or right edge, or a bar along the top or bottom),
 * the sidebar column (channels or conversations, with the voice panel at its foot) and the main
 * view. The rail's position is a user setting; the sidebar sits beside the main view in all four.
 */
export function AppLayout({ position, rail, sidebar, voicePanel, main, sidebarWidth, onResizeSidebar, onCommitSidebar, children }: {
  position: SidebarPosition;
  rail: ReactNode;
  /** Null hides the sidebar column. */
  sidebar: ReactNode | null;
  voicePanel?: ReactNode;
  main: ReactNode;
  sidebarWidth: number;
  onResizeSidebar?: (delta: number) => void;
  onCommitSidebar?: () => void;
  children?: ReactNode;
}) {
  const style = { "--sidebar-width": sidebar ? `${sidebarWidth}px` : "0px" } as CSSProperties;

  // Toasts sit in the corner clear of the rail.
  useEffect(() => {
    document.documentElement.dataset.rail = position;
    return () => { delete document.documentElement.dataset.rail; };
  }, [position]);

  return (
    <div className="app-layout" data-rail={position} data-sidebar={sidebar ? "" : undefined} style={style}>
      <div className="app-rail">{rail}</div>
      {sidebar && (
        <aside className="app-sidebar" ref={glideSidebar}>
          <div className="app-sidebar-content">{sidebar}</div>
          {voicePanel}
          {onResizeSidebar && <ResizeHandle onResize={onResizeSidebar} onCommit={onCommitSidebar ?? (() => {})} />}
        </aside>
      )}
      <main className="app-main main-content">{main}</main>
      {children}
    </div>
  );
}

/** Rooms, people and the voice panel come and go in the sidebar on the compositor (src/lib/glide.ts). */
const glideSidebar = (el: HTMLElement | null) => (el ? glide(el) : undefined);

/** An empty main view: a title and a line of guidance, centered. */
export function EmptyState({ title, children }: { title?: string; children?: ReactNode }) {
  return (
    <div className="layout-empty">
      {title && <h2 className="layout-empty-title">{title}</h2>}
      {children && <p className="layout-empty-text">{children}</p>}
    </div>
  );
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
      identity={sharer.identity}
      username={sharer.username}
      onGoToStreams={() => useChatStore.getState().selectChannel(connectedChannelId)}
    />
  );
}

function MainView({ showingDMs }: { showingDMs: boolean }) {
  const activeDMChannelId = useDMStore((s) => s.activeDMChannelId);
  const { activeServerId, activeChannelId, activeChannelType, hasTextChannels } = useChatStore(useShallow((s) => ({
    activeServerId: s.activeServerId,
    activeChannelId: s.activeChannelId,
    activeChannelType: s.channels.find((c) => c.id === s.activeChannelId)?.type,
    hasTextChannels: s.channels.some((c) => c.type === "text"),
  })));

  if (showingDMs) {
    if (activeDMChannelId) return <DMChatView />;
    return (
      <EmptyState title="Direct messages">
        Pick a conversation, or click someone on the rail to start one. Messages are end-to-end encrypted.
      </EmptyState>
    );
  }
  if (activeChannelId) return activeChannelType === "voice" ? <VoiceChannelView /> : <ChatView />;
  if (!activeServerId) return <div className="layout-empty"><Spinner size={20} label="Loading Flux" /></div>;
  return (
    <EmptyState title={hasTextChannels ? "Pick a channel" : "No channels yet"}>
      {hasTextChannels ? "Choose a channel on the left, or join a room to talk." : "Join a room to talk, or create a channel to write."}
    </EmptyState>
  );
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
  const position = useUIStore((s) => s.sidebarPosition);
  const sidebar = useSidebarWidth();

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

  const sidebarContent = showingDMs ? <DMSidebar /> : activeServerId ? <ChannelSidebar /> : null;

  return (
    <AppLayout
      position={position}
      rail={<ServerSidebar />}
      sidebar={sidebarContent}
      voicePanel={<VoiceStatusBar />}
      main={<MainView showingDMs={showingDMs} />}
      sidebarWidth={sidebar.width}
      onResizeSidebar={sidebar.resize}
      onCommitSidebar={sidebar.commit}
    >
      <Suspense fallback={null}><SettingsModal /></Suspense>
      <RoomToasts />
      <FloatingStream viewingVoice={!showingDMs && viewingVoice} />
    </AppLayout>
  );
}
