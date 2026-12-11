import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactElement } from "react";
import { closeProfileCard } from "@/components/profile/cardStore.js";
import { Popover, type Align, type Rect, type Side } from "@/components/ui/index.js";
import { PersonVolume } from "./PersonVolume.js";

/** How long the pointer rests on a person in a room before their volume opens. */
export const VOLUME_OPEN_MS = 150;
/** How long it stays after the pointer leaves the person and the volume both. */
export const VOLUME_CLOSE_MS = 200;

/** How the volume was opened: by pointing (it closes as the pointer leaves), a click, a key, a right-click. */
type Opened = { by: "hover" | "click" | "key" } | { by: "pointer"; at: Rect };

/**
 * Someone's volume in a room (the call's stage, the sidebar's room card): pointing at the person
 * (their face or name) opens it after VOLUME_OPEN_MS, and it closes VOLUME_CLOSE_MS after the
 * pointer has left both the person and the volume, so the pointer can travel into it. Pressing in
 * it keeps it open, as a click on the face, Enter or Space on it, and a right-click (at the
 * pointer) open it to stay, until Escape, a press elsewhere or a second click on the face. Touch
 * doesn't point, so it only clicks. `enabled` is false for yourself and someone still connecting:
 * nothing opens.
 */
export function useHoverVolume(enabled: boolean) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Pressed in since it opened: it no longer closes as the pointer leaves. */
  const held = useRef(false);
  const clear = () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  };
  useEffect(() => clear, []);
  const shown = enabled ? opened : null;

  const close = () => {
    clear();
    held.current = false;
    setOpened(null);
  };
  const leave = () => {
    clearTimeout(openTimer.current);
    if (shown?.by !== "hover" || held.current) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(close, VOLUME_CLOSE_MS);
  };
  const stay = () => clearTimeout(closeTimer.current);

  return {
    opened: shown,
    close,
    /** The pointer came onto the person. */
    enter: (e: PointerEvent) => {
      if (!enabled || e.pointerType === "touch") return;
      stay();
      if (shown) return;
      clearTimeout(openTimer.current);
      openTimer.current = setTimeout(() => {
        closeProfileCard();
        setOpened((now) => now ?? { by: "hover" });
      }, VOLUME_OPEN_MS);
    },
    leave,
    /** A click on the face (Enter and Space on it click too): opens it to stay, or closes it. */
    toggle: (e: MouseEvent) => {
      clear();
      closeProfileCard();
      if (shown && shown.by !== "hover") close();
      else setOpened({ by: e.detail === 0 ? "key" : "click" });
    },
    /** A right-click: at the pointer, to stay. */
    atPointer: (e: MouseEvent) => {
      e.preventDefault();
      clear();
      closeProfileCard();
      setOpened({ by: "pointer", at: { left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY } });
    },
    panelPointer: {
      onPointerEnter: stay,
      onPointerLeave: leave,
      onPointerDown: () => {
        held.current = true;
        stay();
      },
    },
  };
}

type HoverVolumeState = ReturnType<typeof useHoverVolume>;

/** The volume popover `useHoverVolume` opens, hanging from `anchor` (the person) or at the pointer. */
export function HoverVolumePanel({ state, anchor, username, volume, onChange, side, align, offset }: {
  state: HoverVolumeState;
  anchor: HTMLElement | null;
  username: string;
  volume: number;
  onChange: (volume: number) => void;
  side: Side;
  align: Align;
  offset: number;
}): ReactElement {
  const { opened } = state;
  const atPointer = opened?.by === "pointer";
  return (
    <Popover
      open={!!opened}
      onOpenChange={(open) => { if (!open) state.close(); }}
      anchor={opened?.by === "pointer" ? opened.at : anchor}
      // Presses on the person (the face toggles it, the name opens their card) aren't outside it.
      anchorInside
      side={atPointer ? "right" : side}
      align={atPointer ? "start" : align}
      offset={atPointer ? 2 : offset}
      // Pointing leaves focus where it is; a key puts it on the slider.
      autoFocus={opened?.by === "hover" ? "none" : opened?.by === "key" ? "first" : "panel"}
      panelPointer={state.panelPointer}
      aria-label={`Volume for ${username}`}
    >
      <PersonVolume username={username} volume={volume} onChange={onChange} />
    </Popover>
  );
}
