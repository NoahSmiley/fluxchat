import { setSpeakingLevels } from "@/stores/voice/levels.js";
import { useVoiceStore } from "@/stores/voice/index.js";

/**
 * Feeds the real speaking-level path (stores/voice/levels.ts and `speakingUserIds`) the way the
 * speaking monitor does, every 50 ms: either fixed levels, or simulated speech for some people.
 * Demo input only; the rings just follow whatever level they are given.
 */

const POLL_MS = 50;

/** levels.ts takes raw RMS and maps -40..-6 dBFS to 0..1; this is its inverse. */
function rawFor(level: number): number {
  return 10 ** ((level * 34 - 40) / 20);
}

interface Talker {
  talking: boolean;
  until: number;
  seed: number;
}

let fixed: Record<string, number> = {};
let talkers = new Map<string, Talker>();
let timer: ReturnType<typeof setInterval> | null = null;

function simulated(t: Talker, now: number): number {
  if (now > t.until) {
    t.talking = !t.talking;
    t.until = now + (t.talking ? 1100 + Math.random() * 1600 : 500 + Math.random() * 1400);
  }
  if (!t.talking) return 0;
  const syllable = 0.5 + 0.5 * Math.sin((now / 1000) * 2 * Math.PI * 4.1 + t.seed + Math.sin(now / 310));
  return Math.min(1, 0.18 + 0.75 * syllable * (0.75 + 0.25 * Math.random()));
}

function tick() {
  const now = performance.now();
  const levels: [string, number][] = [];
  for (const [id, level] of Object.entries(fixed)) if (level > 0) levels.push([id, level]);
  for (const [id, t] of talkers) {
    const level = simulated(t, now);
    if (level > 0) levels.push([id, level]);
  }
  setSpeakingLevels(levels.map(([id, level]) => [id, rawFor(level)] as const));
  const speaking = new Set(levels.map(([id]) => id));
  const current = useVoiceStore.getState().speakingUserIds;
  if (speaking.size !== current.size || [...speaking].some((id) => !current.has(id))) {
    useVoiceStore.setState({ speakingUserIds: speaking });
  }
}

function ensureRunning() {
  if (!timer) timer = setInterval(tick, POLL_MS);
}

/** Holds these people at these levels (0..1); everyone else is silent. */
export function setFixedLevels(levels: Record<string, number>) {
  fixed = { ...levels };
  talkers = new Map();
  ensureRunning();
  tick();
}

/** Simulates speech for these people. */
export function animateLevels(ids: string[]) {
  fixed = {};
  talkers = new Map(ids.map((id, i) => [id, { talking: i % 2 === 0, until: 0, seed: i * 1.7 }]));
  ensureRunning();
}
