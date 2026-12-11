import { useState, useEffect, useRef, useCallback, type ReactNode } from "react";
import type { Window as TauriWindow } from "@tauri-apps/api/window";
import { Minus, Square, Copy, X, Plus, RotateCw } from "lucide-react";
import { dbg } from "@/lib/debug.js";
import { useUpdatesStore } from "@/stores/updates.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { RollingCount, Tooltip, isMac } from "@/components/ui/index.js";

const MIN_ZOOM = 0.8;
const MAX_ZOOM = 1.5;
const ZOOM_STEP = 0.1;
const ZOOM_KEY = "app-zoom";

/** Runs a window action; a failure is logged, not thrown. */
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

/**
 * A small titlebar control; its label shows as a tooltip. Window buttons stay out of the tab order,
 * as the system's own never take focus: Tab from the app would reach Close, where Space quits.
 */
function TitlebarButton({ label, shortcut, className, onClick, disabled, windowButton = false, children }: {
  label: string;
  shortcut?: string;
  className?: string;
  onClick: () => void;
  disabled?: boolean;
  windowButton?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label} shortcut={shortcut} side="bottom" describe={false}>
      <button type="button" className={`titlebar-btn ${className ?? ""}`} aria-label={label} onClick={onClick} disabled={disabled} tabIndex={windowButton ? -1 : undefined}>
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * macOS window buttons: graphite at rest, in the system colors while the pointer is over them.
 * Out of the tab order, like the system's.
 */
function MacWindowControls() {
  const toggleFullscreen = () => withWindow(async (win) => win.setFullscreen(!(await win.isFullscreen())));

  return (
    <div className="mac-window-controls">
      <button type="button" className="mac-dot" data-action="close" onClick={closeWindow} aria-label="Close" tabIndex={-1}>
        <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true"><path d="M0.5 0.5L5.5 5.5M5.5 0.5L0.5 5.5" /></svg>
      </button>
      <button type="button" className="mac-dot" data-action="minimize" onClick={minimizeWindow} aria-label="Minimize" tabIndex={-1}>
        <svg width="6" height="2" viewBox="0 0 6 2" aria-hidden="true"><path d="M0.5 1H5.5" /></svg>
      </button>
      <button type="button" className="mac-dot" data-action="fullscreen" onClick={toggleFullscreen} aria-label="Full screen" tabIndex={-1}>
        <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true"><path d="M0.5 2L3 0.5L5.5 2V5.5H0.5V2Z" data-fill="" /></svg>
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
      <TitlebarButton label="Minimize" className="window-control" onClick={minimizeWindow} windowButton><Minus /></TitlebarButton>
      <TitlebarButton label={maximized ? "Restore" : "Maximize"} className="window-control" onClick={toggleMaximize} windowButton>
        {maximized ? <Copy /> : <Square />}
      </TitlebarButton>
      <TitlebarButton label="Close" className="window-control window-control-close" onClick={closeWindow} windowButton><X /></TitlebarButton>
    </div>
  );
}

async function setWebviewZoom(factor: number) {
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  await getCurrentWebviewWindow().setZoom(factor);
}

/** Zoom out, the current zoom (click to reset), zoom in. Ctrl with the wheel or -, = and 0 too. */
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

  // Ctrl+wheel and Ctrl+=/-/0 go through applyZoom so the controls stay in sync.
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

  const percent = Math.round(zoom * 100);
  return (
    <div className="zoom-controls" data-zoomed={percent !== 100 || undefined}>
      <TitlebarButton label="Zoom out" shortcut="Ctrl+-" onClick={() => applyZoom(zoom - ZOOM_STEP)} disabled={zoom <= MIN_ZOOM}>
        <Minus />
      </TitlebarButton>
      <TitlebarButton label="Reset zoom" shortcut="Ctrl+0" className="zoom-level" onClick={() => applyZoom(1)}>
        <RollingCount className="tabular-nums" value={percent} format={(n) => `${n}%`} />
      </TitlebarButton>
      <TitlebarButton label="Zoom in" shortcut="Ctrl+=" onClick={() => applyZoom(zoom + ZOOM_STEP)} disabled={zoom >= MAX_ZOOM}>
        <Plus />
      </TitlebarButton>
    </div>
  );
}

/**
 * Once an update has downloaded (the shell checks hourly, src/stores/updates.ts): one quiet button
 * that installs it and starts Flux again on it. Never during a call: it shows once the call is
 * over, and otherwise the update goes in at the next launch.
 */
function RestartToUpdate() {
  const version = useUpdatesStore((s) => (s.status?.state === "ready" ? s.status.available : null));
  const restarting = useUpdatesStore((s) => s.restarting);
  const restartError = useUpdatesStore((s) => s.restartError);
  const restart = useUpdatesStore((s) => s.restart);
  const inCall = useVoiceStore((s) => s.connectedChannelId !== null);
  if (!version || inCall) return null;
  return (
    <Tooltip content={restartError ?? `Flux ${version} is downloaded. Flux closes and opens again on it.`} side="bottom">
      <button type="button" className="titlebar-btn titlebar-update" onClick={() => void restart()} disabled={restarting}>
        <RotateCw aria-hidden="true" />
        Restart to update
      </button>
    </Tooltip>
  );
}

/** The app draws its own titlebar (the native one is hidden), with platform-styled window controls. */
export function Titlebar() {
  return (
    <div className="titlebar" data-tauri-drag-region>
      {isMac && <MacWindowControls />}
      <div className="titlebar-drag" data-tauri-drag-region />
      <RestartToUpdate />
      <ZoomControls />
      {!isMac && <WindowsWindowControls />}
    </div>
  );
}
