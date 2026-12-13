/**
 * A stream's figures for a bug report ("Copy logs", "Copy diagnostics"): once a second while we
 * stream (the engine's stats) and while we watch (what the video shows and the track receives),
 * the last two minutes, kept in memory only and summarised when copied. The numbers are the
 * readouts' own, so a report from Windows says what the stream was, not what it was set to.
 */

type Value = number | string;
type Kind = "streaming" | "watching";

interface Sample {
  at: number;
  values: Record<string, Value>;
}

/** Seconds kept of each. */
const KEEP = 120;
/** Seconds listed one by one at the end of each. */
const RECENT = 10;

const samples: Record<Kind, Sample[]> = { streaming: [], watching: [] };

export function noteStreamSample(kind: Kind, values: Record<string, Value>, at = Date.now()) {
  const list = samples[kind];
  list.push({ at, values });
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
}

export function clearStreamSamples() {
  samples.streaming = [];
  samples.watching = [];
}

const time = (at: number) => new Date(at).toISOString().slice(11, 19);
const round = (v: number) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);

/** "mean 58.9, min 52, max 60" for a numeric field (negative: not measured, left out). */
function spread(list: Sample[], key: string): string | null {
  const values = list.map((s) => s.values[key]).filter((v): v is number => typeof v === "number" && v >= 0);
  if (values.length === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return `${key} mean ${round(mean)}, min ${round(Math.min(...values))}, max ${round(Math.max(...values))}`;
}

/** Each text field's values over the stretch, most seen first ("1920x1080 x58, 1280x720 x2"). */
function seen(list: Sample[], key: string): string | null {
  const counts = new Map<string, number>();
  for (const s of list) {
    const v = s.values[key];
    if (typeof v === "string" && v) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  return `${key} ${[...counts].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} x${n}`).join(", ")}`;
}

function section(kind: Kind, title: string): string[] {
  const list = samples[kind];
  if (list.length === 0) return [];
  const keys = Object.keys(list[list.length - 1].values);
  const lines = [`${title}, ${list.length} s from ${time(list[0].at)} to ${time(list[list.length - 1].at)} UTC:`];
  for (const key of keys) {
    const line = typeof list[list.length - 1].values[key] === "number" ? spread(list, key) : seen(list, key);
    if (line) lines.push(`  ${line}`);
  }
  lines.push(`  Last ${Math.min(RECENT, list.length)} s:`);
  for (const s of list.slice(-RECENT)) {
    lines.push(`  ${time(s.at)} ${Object.entries(s.values).map(([k, v]) => `${k}=${typeof v === "number" ? round(v) : v}`).join(" ")}`);
  }
  return lines;
}

/** The stream section of a diagnostics report; empty when we neither streamed nor watched. */
export function streamDiagnostics(): string {
  const lines = [...section("streaming", "Streaming"), ...section("watching", "Watching")];
  return lines.length > 0 ? `=== Stream ===\n${lines.join("\n")}` : "=== Stream ===\nNot streaming or watching in the last two minutes.";
}
