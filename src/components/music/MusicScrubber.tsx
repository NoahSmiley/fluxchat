import { useLayoutEffect, useRef } from "react";
import { Spinner } from "@/components/ui/index.js";
import type { MusicCurrent } from "@/types/shared.js";
import { formatTime } from "./format.js";
import { Scrubber } from "./scrub.js";

/**
 * Where the room is in the track, and the way to move it: a bar with the shared Slider's look, the
 * time under it. Scrubber (scrub.ts) draws it and owns the drag, so nothing here re-renders while
 * it moves; React only lays it out.
 */
export function MusicScrubber({ current, onSeek }: { current: MusicCurrent; onSeek: (ms: number) => Promise<void> }) {
  const bar = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLSpanElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const scrubber = useRef<Scrubber | null>(null);
  const seek = useRef(onSeek);
  useLayoutEffect(() => {
    seek.current = onSeek;
  });

  useLayoutEffect(() => {
    const parts = { bar: bar.current!, fill: fill.current!, thumb: thumb.current!, time: time.current! };
    const s = new Scrubber(parts, (ms) => seek.current(ms));
    scrubber.current = s;
    const resized = typeof ResizeObserver === "function" ? new ResizeObserver(() => s.measure()) : null;
    resized?.observe(parts.bar);
    s.measure();
    return () => {
      resized?.disconnect();
      s.dispose();
      scrubber.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    scrubber.current?.update(current);
  }, [current]);

  const { entry, loading } = current;
  return (
    <div className="music-progress">
      <div
        ref={bar}
        className="music-scrubber"
        role="slider"
        tabIndex={loading ? -1 : 0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={entry.durationMs}
        aria-disabled={loading || undefined}
        data-disabled={loading || undefined}
        onPointerDown={(e) => {
          if (!scrubber.current?.pointerDown(e, e.currentTarget.getBoundingClientRect())) return;
          // The press is the bar's: no text selection, and keys work on it from here.
          e.preventDefault();
          e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => scrubber.current?.pointerMove(e)}
        onPointerUp={(e) => scrubber.current?.pointerUp(e)}
        onPointerCancel={(e) => scrubber.current?.cancel(e.pointerId)}
        onLostPointerCapture={(e) => scrubber.current?.cancel(e.pointerId)}
        onKeyDown={(e) => {
          if (!e.altKey && !e.ctrlKey && !e.metaKey && scrubber.current?.keyDown(e.key)) e.preventDefault();
        }}
        onKeyUp={(e) => scrubber.current?.keyUp(e.key)}
        onBlur={() => scrubber.current?.flushKeys()}
      >
        <span className="music-scrubber-track">
          <span ref={fill} className="music-scrubber-fill" />
        </span>
        <span ref={thumb} className="music-scrubber-thumb" />
      </div>
      <div className="music-progress-times">
        {/* Written by Scrubber as the second changes. */}
        <span ref={time} className="music-progress-time" hidden={loading} />
        {loading && (
          <span className="music-progress-time music-loading">
            <Spinner size={12} />{entry.source === "youtube" ? "Getting it from YouTube" : "Getting it ready"}
          </span>
        )}
        <span className="music-progress-time">{formatTime(entry.durationMs)}</span>
      </div>
    </div>
  );
}
