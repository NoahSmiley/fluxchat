import { useState, useEffect, useRef, useCallback } from "react";
import type { Window as TauriWindow } from "@tauri-apps/api/window";
import { Minus, Square, Copy, X, ZoomIn, ZoomOut, RotateCcw } from "lucide-react";
import { dbg } from "@/lib/debug.js";

const isMac = navigator.platform.toUpperCase().includes("MAC");

const MIN_ZOOM = 0.8;
const MAX_ZOOM = 1.5;
const ZOOM_STEP = 0.1;
const ZOOM_KEY = "app-zoom";

/** Runs a window action; outside Tauri (plain browser) there's no window to act on. */
async function withWindow(action: (win: TauriWindow) => Promise<unknown>) {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await action(getCurrentWindow());
  } catch (e) {
    dbg("ui", "Window action failed", e);
  }
}

const closeWindow = () => withWindow((win) => win.close());
const minimizeWindow = () => withWindow((win) => win.minimize());

function MacWindowControls() {
  const [hovered, setHovered] = useState(false);
  const toggleFullscreen = () => withWindow(async (win) => win.setFullscreen(!(await win.isFullscreen())));

  return (
    <div className="mac-window-controls" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      <button className="mac-dot mac-close" onClick={closeWindow} title="Close">
        {hovered && (
          <svg width="6" height="6" viewBox="0 0 6 6">
            <path d="M0.5 0.5L5.5 5.5M5.5 0.5L0.5 5.5" stroke="rgba(0,0,0,0.65)" strokeWidth="1.2" />
          </svg>
        )}
      </button>
      <button className="mac-dot mac-minimize" onClick={minimizeWindow} title="Minimize">
        {hovered && (
          <svg width="6" height="2" viewBox="0 0 6 2">
            <path d="M0.5 1H5.5" stroke="rgba(0,0,0,0.65)" strokeWidth="1.2" />
          </svg>
        )}
      </button>
      <button className="mac-dot mac-maximize" onClick={toggleFullscreen} title="Fullscreen">
        {hovered && (
          <svg width="6" height="6" viewBox="0 0 6 6">
            <path d="M0.5 2L3 0.5L5.5 2V5.5H0.5V2Z" fill="rgba(0,0,0,0.65)" />
          </svg>
        )}
      </button>
    </div>
  );
}

function WindowsWindowControls() {
  const [maximized, setMaximized] = useState(false);
  const syncMaximized = useCallback(() => withWindow(async (win) => setMaximized(await win.isMaximized())), []);

  useEffect(() => {
    syncMaximized();
    window.addEventListener("resize", syncMaximized);
    return () => window.removeEventListener("resize", syncMaximized);
  }, [syncMaximized]);

  const toggleMaximize = () => withWindow(async (win) => {
    await win.toggleMaximize();
    setMaximized(await win.isMaximized());
  });

  return (
    <div className="window-controls">
      <button className="window-control-btn" onClick={minimizeWindow} title="Minimize">
        <Minus size={12} />
      </button>
      <button className="window-control-btn" onClick={toggleMaximize} title={maximized ? "Restore" : "Maximize"}>
        {maximized ? <Copy size={10} /> : <Square size={10} />}
      </button>
      <button className="window-control-btn window-control-close" onClick={closeWindow} title="Close">
        <X size={12} />
      </button>
    </div>
  );
}

async function setWebviewZoom(factor: number) {
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  await getCurrentWebviewWindow().setZoom(factor);
}

function ZoomControls() {
  const [zoom, setZoom] = useState(() => parseFloat(localStorage.getItem(ZOOM_KEY) ?? "1"));
  const zoomRef = useRef(zoom);

  const applyZoom = useCallback(async (factor: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(factor * 100) / 100));
    try {
      await setWebviewZoom(clamped);
      zoomRef.current = clamped;
      setZoom(clamped);
      localStorage.setItem(ZOOM_KEY, String(clamped));
    } catch (e) {
      dbg("ui", "Zoom failed", e);
    }
  }, []);

  useEffect(() => {
    setWebviewZoom(zoomRef.current).catch(() => {});
  }, []);

  // Ctrl+wheel and Ctrl+=/-/0 go through applyZoom so the buttons stay in sync.
  useEffect(() => {
    function handleWheel(e: WheelEvent) {
      if (!e.ctrlKey) return;
      e.preventDefault();
      applyZoom(zoomRef.current + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (!e.ctrlKey) return;
      const target = e.key === "=" || e.key === "+" ? zoomRef.current + ZOOM_STEP
        : e.key === "-" ? zoomRef.current - ZOOM_STEP
        : e.key === "0" ? 1
        : null;
      if (target === null) return;
      e.preventDefault();
      applyZoom(target);
    }
    window.addEventListener("wheel", handleWheel, { passive: false });
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [applyZoom]);

  return (
    <div className="zoom-controls">
      <button className="window-control-btn zoom-btn" onClick={() => applyZoom(zoom - ZOOM_STEP)} title="Zoom Out" disabled={zoom <= MIN_ZOOM}>
        <ZoomOut size={12} />
      </button>
      <button className="window-control-btn zoom-btn" onClick={() => applyZoom(1)} title={`Reset Zoom (${Math.round(zoom * 100)}%)`}>
        <RotateCcw size={10} />
      </button>
      <button className="window-control-btn zoom-btn" onClick={() => applyZoom(zoom + ZOOM_STEP)} title="Zoom In" disabled={zoom >= MAX_ZOOM}>
        <ZoomIn size={12} />
      </button>
    </div>
  );
}

/** The app draws its own titlebar (the native one is hidden), with platform-styled window controls. */
export function Titlebar() {
  return (
    <div className={`titlebar ${isMac ? "titlebar-mac" : ""}`} data-tauri-drag-region>
      {isMac && <MacWindowControls />}
      <ZoomControls />
      {!isMac && <WindowsWindowControls />}
    </div>
  );
}
