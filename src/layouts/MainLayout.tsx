import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore, teardownChatEvents } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { startNotificationSync } from "@/stores/notificationSync.js";
import { useUIStore } from "@/stores/ui.js";
import { gateway } from "@/lib/ws.js";
import { glide } from "@/lib/glide.js";
import { requestNotificationPermission } from "@/lib/notifications.js";
import { useKeybindListener } from "@/hooks/useKeybindListener.js";
import { useIdleDetection } from "@/hooks/useIdleDetection.js";
import { SlideSwap, Spinner, sideInOrder, slideIn } from "@/components/ui/index.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { ChannelSidebar } from "@/components/sidebar/ChannelSidebar.js";
import { DMSidebar } from "@/components/sidebar/DMSidebar.js";
import { ChatView } from "@/components/chat/ChatView.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { MessageGuard } from "@/components/chat/formatting/MessageGuard.js";
import { VoiceChannelView } from "@/components/voice/VoiceChannelView.js";
import { VoiceStatusBar } from "@/components/voice/VoiceStatusBar.js";
import { RoomToasts } from "@/components/voice/RoomToasts.js";
import { NoiseToast } from "@/components/voice/NoiseToast.js";
import { DMKeysDialogs } from "@/components/dm-keys/DMKeysDialogs.js";
import { FloatingStream } from "@/components/voice/FloatingStream.js";
import { StreamToasts } from "@/components/voice/StreamToasts.js";
import { followPopout } from "@/components/voice/watchActions.js";
import { ProfileCardHost } from "@/components/profile/ProfileCardHost.js";
import { useMainFloor } from "./mainFloor.js";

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

/** Rooms, people and the voice panel come and go in the sidebar on the compositor (src/lib/glide.ts). */
const glideSidebar = (el: HTMLElement | null) => (el ? glide(el) : undefined);

/**
 * The rail's two places, in its order: the server, then Direct messages. Switching between them is
 * switching sibling tabs (docs/MOTION.md): the new one comes in from its side of the rail, below
 * on a rail down an edge, to the right on a bar along the top or bottom.
 */
const RAIL_ORDER = ["server", "dms"] as const;

/**
 * The rail switching between the server and Direct messages: the sidebar's content slides over
 * (SlideSwap), and the main view's new conversation slides in from the same side. Only the
 * conversations move; the call view (its own motion) and the empty states land as they are.
 */
function useRailSwitch(main: HTMLElement | null, place: "server" | "dms", axis: "x" | "y") {
  const shown = useRef(place);
  useLayoutEffect(() => {
    const previous = shown.current;
    shown.current = place;
    if (previous === place || !main) return;
    const side = sideInOrder(RAIL_ORDER, axis)(previous, place);
    const pane = main.querySelector<HTMLElement>(":scope > .chat-split .msg-pane, :scope > .chat-view .msg-pane");
    if (side && pane) slideIn(pane, side);
  }, [main, place, axis]);
}

/** An empty main view: a title and a line of guidance, centered. */
function EmptyState({ title, children }: { title?: string; children?: ReactNode }) {
  return (
    <div className="layout-empty">
      {title && <h2 className="layout-empty-title">{title}</h2>}
      {children && <p className="layout-empty-text">{children}</p>}
    </div>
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
      <EmptyState title="Pick a conversation">
        Choose one on the left, or click someone on the rail and choose Message.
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

/**
 * The window's grid: the rail (down the left or right edge, or a bar along the top or bottom),
 * the sidebar column (channels or conversations, with the voice panel at its foot) and the main
 * view. The rail's position is a user setting; the sidebar sits beside the main view in all four.
 */
export function MainLayout() {
  const position = useUIStore((s) => s.sidebarPosition);
  // Toasts sit in the corner clear of the rail.
  useEffect(() => {
    document.documentElement.dataset.rail = position;
    return () => { delete document.documentElement.dataset.rail; };
  }, [position]);
  useKeybindListener();
  useIdleDetection();
  const { loadServers, selectServer, servers, activeServerId } = useChatStore(useShallow((s) => ({
    loadServers: s.loadServers,
    selectServer: s.selectServer,
    servers: s.servers,
    activeServerId: s.activeServerId,
  })));
  const showingDMs = useDMStore((s) => s.showingDMs);
  const sidebar = useSidebarWidth();
  const [main, setMain] = useState<HTMLElement | null>(null);
  useMainFloor(main);
  const railAxis = position === "top" || position === "bottom" ? "x" : "y";
  useRailSwitch(main, showingDMs ? "dms" : "server", railAxis);

  useEffect(() => {
    // Before connecting: it loads the server's copy of the settings on each connect.
    const stopNotificationSync = startNotificationSync();
    gateway.connect();
    loadServers();
    requestNotificationPermission();
    return () => {
      stopNotificationSync();
      teardownChatEvents();
      gateway.disconnect();
    };
  }, [loadServers]);

  // The watched stream's own window, closed with its close button, stops watching.
  useEffect(() => followPopout(), []);

  // Flux is used with a single server; open it as soon as it's known.
  useEffect(() => {
    if (servers.length === 1 && !activeServerId && !showingDMs) selectServer(servers[0].id);
  }, [servers, activeServerId, showingDMs, selectServer]);

  // Null hides the sidebar column.
  const sidebarContent = showingDMs ? <DMSidebar /> : activeServerId ? <ChannelSidebar /> : null;
  const style = { "--sidebar-width": sidebarContent ? `${sidebar.width}px` : "0px" } as CSSProperties;

  return (
    <div className="app-layout" data-rail={position} data-sidebar={sidebarContent ? "" : undefined} style={style}>
      <div className="app-rail"><ServerSidebar /></div>
      {sidebarContent && (
        <aside className="app-sidebar" ref={glideSidebar}>
          <div className="app-sidebar-content">
            <SlideSwap swapKey={showingDMs ? "dms" : "server"} from={sideInOrder(RAIL_ORDER, railAxis)} className="app-sidebar-swap">
              {sidebarContent}
            </SlideSwap>
          </div>
          <VoiceStatusBar />
          <ResizeHandle onResize={sidebar.resize} onCommit={sidebar.commit} />
        </aside>
      )}
      <main ref={setMain} className="app-main main-content"><MainView showingDMs={showingDMs} /></main>
      <Suspense fallback={null}><SettingsModal /></Suspense>
      <RoomToasts />
      <NoiseToast />
      <StreamToasts />
      <DMKeysDialogs />
      {/* The stream you watch, wherever you look but the call's Streams tab. */}
      <FloatingStream />
      {/* Masked links ask before they open, and spoilers reveal, wherever message text shows. */}
      <MessageGuard />
      {/* Anyone's profile card, from their avatar wherever it shows. */}
      <ProfileCardHost />
    </div>
  );
}
