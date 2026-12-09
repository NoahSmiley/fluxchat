import { useEffect, useRef, useCallback, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Maximize2, X } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { IconButton } from "@/components/ui/index.js";
import type { FloatingCorner } from "@/stores/voice/types.js";
import { OwnStreamPreview } from "./OwnStreamPreview.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";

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

interface Props {
  /** The member sharing. */
  participantId: string;
  /** Who publishes it in the screen room (the member, or `<userId>-stream`). */
  identity: string;
  username: string;
  onGoToStreams: () => void;
}

/**
 * Picture-in-picture of the pinned stream, in a corner of the main view: drag to snap to another
 * corner, resize from the inner corner, double-click to open it in the call. Its controls show on
 * hover. Our own native stream shows its local preview.
 */
export function PinnedStreamFloating({ participantId, identity, username: accountName, onGoToStreams }: Props) {
  // The name the server shows: their nickname there.
  const username = useDisplayName(participantId, accountName);
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { room, ownNative, floatingCorner, setFloatingCorner, dismissFloating, floatingSize, setFloatingSize } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom,
    ownNative: s.localIdentity === participantId,
    floatingCorner: s.floatingCorner,
    setFloatingCorner: s.setFloatingCorner,
    dismissFloating: s.dismissFloating,
    floatingSize: s.floatingSize,
    setFloatingSize: s.setFloatingSize,
  })));
  useScreenShareVideo(videoRef, ownNative ? null : room, identity, "preview");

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
      onDoubleClick={onGoToStreams}
      role="region"
      aria-label={ownNative ? "Your stream, picture in picture" : `${username}'s screen, picture in picture`}
    >
      {ownNative
        ? <OwnStreamPreview className="floating-stream-video" size={640} />
        : <video ref={videoRef} autoPlay playsInline muted className="floating-stream-video" />}
      <span className="stream-chip floating-stream-label">{ownNative ? "You" : username}</span>
      <div className="stream-chip floating-stream-actions" onMouseDown={stopDrag} onDoubleClick={stopDrag}>
        <IconButton size="sm" label="Open in call" icon={<Maximize2 />} tooltipSide="bottom" onClick={onGoToStreams} />
        <IconButton size="sm" label="Close" icon={<X />} tooltipSide="bottom" onClick={dismissFloating} />
      </div>
      <div className={`floating-stream-resize corner-${floatingCorner}`} onMouseDown={onResizeMouseDown} aria-hidden="true" />
    </div>
  );
}
