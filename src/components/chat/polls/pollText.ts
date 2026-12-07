import twemoji from "twemoji";
import type { Poll } from "@/types/shared.js";
import { escapeHtml, TWEMOJI_OPTIONS } from "@/lib/emoji.js";

/** The server's limits (crate::polls), checked here first so Post enables only for a poll it takes. */
export const MAX_QUESTION = 300;
export const MAX_ANSWER = 55;
export const MIN_ANSWERS = 2;
export const MAX_ANSWERS = 10;

export const DURATIONS = [
  { value: "1", label: "1 hour" },
  { value: "4", label: "4 hours" },
  { value: "8", label: "8 hours" },
  { value: "24", label: "24 hours" },
  { value: "72", label: "3 days" },
  { value: "168", label: "1 week" },
] as const;
export type DurationValue = (typeof DURATIONS)[number]["value"];
export const DEFAULT_DURATION: DurationValue = "24";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const votesLabel = (n: number) => plural(n, "vote", "votes");

/**
 * "3 hours left": days from a day and a half on (a 24-hour poll says "24 hours left"), hours from
 * an hour, else minutes (at least one).
 */
export function timeLeft(ms: number): string {
  if (ms >= 1.5 * DAY) return `${plural(Math.round(ms / DAY), "day", "days")} left`;
  if (ms >= HOUR) return `${plural(Math.round(ms / HOUR), "hour", "hours")} left`;
  return `${plural(Math.min(59, Math.max(1, Math.ceil(ms / MINUTE))), "minute", "minutes")} left`;
}

/** The line under a poll: "12 votes · 3 hours left", or "Ended · 12 votes". */
export function pollStatus(poll: Pick<Poll, "voterCount">, ended: boolean, msLeft: number): string {
  return ended ? `Ended · ${votesLabel(poll.voterCount)}` : `${votesLabel(poll.voterCount)} · ${timeLeft(msLeft)}`;
}

/** An answer as HTML: its text, with emoji drawn as the app's images (no links: a row is for picking). */
export const answerHtml = (text: string) => twemoji.parse(escapeHtml(text), TWEMOJI_OPTIONS);

/** An answer's share of the people who voted, in whole percent. */
export const share = (count: number, voterCount: number) => (voterCount > 0 ? Math.round((count / voterCount) * 100) : 0);

const MAX_NAMES = 8;

/** Who chose an answer: "You, tim and maya", "tim, maya and 4 more". */
export function chosenBy(voterIds: string[], nameOf: (id: string) => string, selfId?: string): string {
  const names = [...voterIds.filter((id) => id === selfId).map(() => "You"), ...voterIds.filter((id) => id !== selfId).map(nameOf)];
  const shown = names.length > MAX_NAMES ? names.slice(0, MAX_NAMES - 1) : names;
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : (shown[0] ?? "");
}

export interface PollCheck {
  /** Post can go. */
  ok: boolean;
  /** Answers filled in, trimmed: what goes out. */
  answers: string[];
  /** Indexes of fields that repeat an earlier answer. */
  repeats: number[];
  /** What to say, if anything: only for what can't be fixed by filling fields in. */
  error: string | null;
}

/**
 * The Create poll form's check, the server's rules: a question; two to ten answers, trimmed, no
 * longer than their limits and none given twice (any case). Empty answer fields are left out.
 */
export function checkPoll(question: string, fields: string[]): PollCheck {
  const answers = fields.map((a) => a.trim()).filter(Boolean);
  const seen = new Set<string>();
  const repeats: number[] = [];
  fields.forEach((field, i) => {
    const key = field.trim().toLowerCase();
    if (!key) return;
    if (seen.has(key)) repeats.push(i);
    seen.add(key);
  });
  const tooLong = question.trim().length > MAX_QUESTION || answers.some((a) => a.length > MAX_ANSWER);
  const error = repeats.length > 0
    ? "Each answer can be given only once."
    : tooLong ? `Questions take up to ${MAX_QUESTION} characters, answers up to ${MAX_ANSWER}.` : null;
  const ok = !!question.trim() && answers.length >= MIN_ANSWERS && answers.length <= MAX_ANSWERS && !error;
  return { ok, answers, repeats, error };
}
