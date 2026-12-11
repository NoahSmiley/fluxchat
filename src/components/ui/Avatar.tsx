import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { avatarUrl } from "@/lib/profileImages.js";
import { trackLevel, wakeLevels } from "./avatarLevel.js";
import "./Avatar.css";

export type AvatarStatus = "online" | "idle" | "dnd" | "offline" | "invisible";

const STATUS_LABELS: Record<Exclude<AvatarStatus, "invisible">, string> = {
  online: "Online",
  idle: "Idle",
  dnd: "Do not disturb",
  offline: "Offline",
};

export interface AvatarProps {
  /** Whose avatar: the accessible name, and the initials when there is no photo. */
  name: string;
  /** The photo. An avatar the server keeps (src/lib/profileImages.ts) loads from the server this app talks to. */
  src?: string | null;
  /** Diameter in px. Common sizes: 20, 24, 32, 40, 80. */
  size?: number;
  /** Presence dot. "invisible" reads as offline. Omit for no dot. */
  status?: AvatarStatus | null;
  /**
   * Speaking level, 0..1, as a number or a function polled every frame (cheaper for live audio:
   * no re-render per sample). The ring, around the face, shows at an opacity that follows it and
   * changes at once, with no fade. Omit for no ring.
   */
  level?: number | (() => number);
  /** Beside a visible name: hide from screen readers instead of announcing the name again. */
  decorative?: boolean;
  className?: string;
}

/** Up to two initials: "noah" is N, "Tim Smiley" is TS. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = [...words[0]][0];
  const last = words.length > 1 ? [...words[words.length - 1]][0] : "";
  return (first + last).toUpperCase();
}

/** A person: their photo or initials, an optional presence dot, and a ring while they speak. */
export function Avatar({ name, src, size = 32, status, level, decorative = false, className }: AvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const ringRef = useRef<HTMLSpanElement>(null);
  const levelRef = useRef(level);
  useLayoutEffect(() => {
    if (levelRef.current === level) return;
    levelRef.current = level;
    // The ring loop sleeps while nothing moves (avatarLevel.ts): a new level must wake it.
    wakeLevels();
  });

  const hasRing = level !== undefined;
  useEffect(() => {
    const el = ringRef.current;
    if (!hasRing || !el) return;
    const read = () => {
      const current = levelRef.current;
      return typeof current === "function" ? current() : (current ?? 0);
    };
    return trackLevel(el, read, Math.min(Math.max(size * 0.075, 2), 4.5));
  }, [hasRing, size]);

  const photo = avatarUrl(src);
  const showPhoto = !!photo && failedSrc !== photo;
  const dot = status === "invisible" ? "offline" : (status ?? null);
  // A status that changes while it shows pops in anew (docs/MOTION.md); the first just shows.
  const [shownDot, setShownDot] = useState({ dot, turns: 0 });
  if (shownDot.dot !== dot) setShownDot({ dot, turns: shownDot.turns + 1 });
  const text = initials(name);
  const label = dot ? `${name}, ${STATUS_LABELS[dot]}` : name;

  return (
    <span
      className={`ui-avatar ${className ?? ""}`}
      style={{ "--avatar-size": `${size}px` }}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
    >
      <span className="ui-avatar-face">
        {showPhoto ? (
          <img src={photo} alt="" draggable={false} onError={() => setFailedSrc(photo)} />
        ) : (
          <span className="ui-avatar-initials" data-count={text.length} aria-hidden="true">{text}</span>
        )}
      </span>
      {hasRing && <span ref={ringRef} className="ui-avatar-ring" aria-hidden="true" />}
      {dot && <span key={shownDot.turns} className="ui-avatar-status" data-status={dot} data-pop={shownDot.turns > 0 || undefined} aria-hidden="true" />}
    </span>
  );
}
