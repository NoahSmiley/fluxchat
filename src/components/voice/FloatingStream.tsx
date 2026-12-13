import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Maximize2, X } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore, type ScreenShareInfo } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { IconButton } from "@/components/ui/index.js";
import type { FloatingCorner } from "@/stores/voice/types.js";
import { OwnStreamPreview } from "./OwnStreamPreview.js";
import { WatchedStreamVolume } from "./StreamTile.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";
import { useStreamReadout } from "./useStreamReadout.js";
import { formatVideoStats, useVideoStats, videoStatsDetail } from "./useVideoStats.js";
import { openCall, stopWatching } from "./watchActions.js";

const MIN_WIDTH = 200;
const MAX_WIDTH = 800;

/** The corner of `area` (the main view the picture floats in) nearest a point. */
function nearestCorner(x: number, y: number, area: DOMRect): FloatingCorner {
  const vertical = y < area.top + area.height / 2 ? "top" : "bottom";
  const horizontal = x < area.left + area.width / 2 ? "left" : "right";
  return `${vertical}-${horizontal}`;
}

/** Runs `onMove` / `onUp` for document mouse events while `active`, with text selection off. */
function useDocumentDrag(active: boolean, onMove: (e: MouseEvent) => void, onUp: (e: MouseEvent) => void) {
  useEffect(() => {
    if (!active) return;
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.userSelect = "none";
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
    };
  }, [active, onMove, onUp]);
}

/**
 * The watched stream, picture in picture, in a corner of the main view: drag to snap to another
 * corner, resize from the inner corner, double-click (or Open in call) to go back to it on the
 * Streams tab. Close stops watching. Its controls show on hover. Our own stream shows its local
 * preview.
 */
function FloatingPlayer({ sharer }: { sharer: ScreenShareInfo }) {
  const { participantId, identity } = sharer;
  // The name the server shows: their nickname there.
  const username = useDisplayName(participantId, sharer.username);
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { room, ownNative, floatingCorner, setFloatingCorner, floatingSize, setFloatingSize } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom,
    ownNative: s.localIdentity === participantId,
    floatingCorner: s.floatingCorner,
    setFloatingCorner: s.setFloatingCorner,
    floatingSize: s.floatingSize,
    setFloatingSize: s.setFloatingSize,
  })));
  const publication = useScreenShareVideo(videoRef, ownNative ? null : room, identity);
  // What it really is, as on the Streams tab (measured here, the streamer's target beside it).
  const stats = useVideoStats(videoRef, !ownNative, publication?.track ?? null);
  const target = useStreamReadout(ownNative ? null : room, participantId, stats);
  const openInCall = () => void openCall("streams");

  // In the corner the toasts stack from, the toasts stand on it rather than over it.
  useLayoutEffect(() => {
    if (floatingCorner !== "bottom-right") return;
    const root = document.documentElement.style;
    root.setProperty("--toast-lift", `${floatingSize.height + 16}px`);
    return () => {
      root.removeProperty("--toast-lift");
    };
  }, [floatingCorner, floatingSize.height]);

  const dragStart = useRef<{ mouseX: number; mouseY: number; elX: number; elY: number } | null>(null);
  const [dragPosition, setDragPosition] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const resizeStart = useRef<{ mouseX: number; mouseY: number; width: number } | null>(null);
  const [resizing, setResizing] = useState(false);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragStart.current = { mouseX: e.clientX, mouseY: e.clientY, elX: rect.left, elY: rect.top };
    setDragging(true);
    setDragPosition(null);
  }, []);

  const onDragMove = useCallback((e: MouseEvent) => {
    const start = dragStart.current;
    if (start) setDragPosition({ x: start.elX + e.clientX - start.mouseX, y: start.elY + e.clientY - start.mouseY });
  }, []);

  const onDragEnd = useCallback((e: MouseEvent) => {
    dragStart.current = null;
    setDragging(false);
    setDragPosition(null);
    const area = containerRef.current?.parentElement?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    setFloatingCorner(nearestCorner(e.clientX, e.clientY, area));
  }, [setFloatingCorner]);

  const onResizeMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    resizeStart.current = { mouseX: e.clientX, mouseY: e.clientY, width: floatingSize.width };
    setResizing(true);
  }, [floatingSize]);

  const onResizeMove = useCallback((e: MouseEvent) => {
    const start = resizeStart.current;
    if (!start) return;
    // The handle sits on the inner corner, so growing means moving away from the snapped corner.
    const dx = floatingCorner.includes("right") ? start.mouseX - e.clientX : e.clientX - start.mouseX;
    const dy = floatingCorner.includes("bottom") ? start.mouseY - e.clientY : e.clientY - start.mouseY;
    const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, start.width + Math.max(dx, dy)));
    setFloatingSize({ width, height: Math.round((width * 9) / 16) });
  }, [floatingCorner, setFloatingSize]);

  const onResizeEnd = useCallback(() => {
    resizeStart.current = null;
    setResizing(false);
  }, []);

  useDocumentDrag(dragging, onDragMove, onDragEnd);
  useDocumentDrag(resizing, onResizeMove, onResizeEnd);

  const style: React.CSSProperties = dragPosition
    ? { position: "fixed", left: dragPosition.x, top: dragPosition.y, width: floatingSize.width, height: floatingSize.height, transition: "none" }
    : { width: floatingSize.width, height: floatingSize.height };

  const stopDrag = (e: React.MouseEvent) => e.stopPropagation();

  return (
    <div
      ref={containerRef}
      className={`floating-stream-pip ${dragging ? "dragging" : ""} corner-${floatingCorner}`}
      style={style}
      onMouseDown={onMouseDown}
      onDoubleClick={openInCall}
      role="region"
      aria-label={ownNative ? "Your stream, picture in picture" : `${username}'s screen, picture in picture`}
    >
      {ownNative
        ? <OwnStreamPreview className="floating-stream-video" size={640} />
        : <video ref={videoRef} autoPlay playsInline muted className="floating-stream-video" />}
      <span className="stream-chip floating-stream-label">{ownNative ? "You" : username}</span>
      {stats && (
        <span className="stream-chip floating-stream-stats" title={videoStatsDetail(stats, target)}>
          {formatVideoStats(stats, target)}
        </span>
      )}
      <div className="stream-chip floating-stream-actions" onMouseDown={stopDrag} onDoubleClick={stopDrag}>
        {!ownNative && <WatchedStreamVolume participantId={participantId} name={username} />}
        <IconButton size="sm" label="Open in call" icon={<Maximize2 />} tooltipSide="bottom" onClick={openInCall} />
        <IconButton size="sm" label="Stop watching" icon={<X />} tooltipSide="bottom" onClick={stopWatching} />
      </div>
      <div className={`floating-stream-resize corner-${floatingCorner}`} onMouseDown={onResizeMouseDown} aria-hidden="true" />
    </div>
  );
}

/**
 * The stream you watch, wherever you look in the window but the call's Streams tab (which shows it
 * itself): over the call's Voice, Music and Sounds tabs, a channel, direct messages, settings. So a
 * watched stream never drops out of sight, and moving around never stops watching it. Not while it
 * is in its own window. It floats on a stage that shares the main view's grid area
 * (screen-share-viewer.css), so it never covers the rail or the sidebar.
 */
export function FloatingStream() {
  const { sharer, poppedOut } = useVoiceStore(useShallow((s) => ({
    sharer: s.connectedChannelId ? s.screenSharers.find((x) => x.participantId === s.watchedScreenShare) : undefined,
    poppedOut: s.streamPoppedOut,
  })));
  const onStreams = useCallTabRequest((s) => s.shown === "streams");
  if (!sharer || poppedOut || onStreams) return null;
  return (
    <div className="floating-stream-stage">
      <FloatingPlayer key={sharer.identity} sharer={sharer} />
    </div>
  );
}
