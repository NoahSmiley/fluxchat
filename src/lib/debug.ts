/**
 * Debug log. Every dbg() call lands in a ring buffer; it is also printed to the
 * console when debug logging is on (Settings > Debug, or
 * `localStorage.setItem("flux-debug", "true")`).
 *
 * From DevTools: `__fluxDebugLogs` is the buffer, `__fluxDumpLogs()` copies it as text.
 */

const MAX_LOG_ENTRIES = 2000;
const STORAGE_KEY = "flux-debug";
const SCOPE_STYLE = "color: #5865f2; font-weight: bold";
const MESSAGE_STYLE = "color: inherit; font-weight: normal";

interface LogEntry {
  ts: string;
  scope: string;
  msg: string;
  data?: unknown;
}

declare global {
  interface Window {
    __fluxDebugLogs: LogEntry[];
    __fluxDumpLogs: () => string;
  }
}

const logBuffer: LogEntry[] = [];

export function getDebugEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setDebugEnabled(enabled: boolean) {
  localStorage.setItem(STORAGE_KEY, String(enabled));
  if (enabled) console.log("%c[Flux Debug] Enabled; logs also collect in window.__fluxDebugLogs", SCOPE_STYLE);
  else console.log("%c[Flux Debug] Disabled", "color: #999");
}

export function dbg(scope: string, msg: string, data?: unknown) {
  logBuffer.push({ ts: new Date().toISOString(), scope, msg, ...(data !== undefined && { data }) });
  if (logBuffer.length > MAX_LOG_ENTRIES) logBuffer.shift();

  if (!getDebugEnabled()) return;
  const args: unknown[] = [`%c[${scope}]%c ${msg}`, SCOPE_STYLE, MESSAGE_STYLE];
  if (data !== undefined) args.push(data);
  console.log(...args);
}

/** The buffered log as text, for pasting into a bug report. */
export function dumpLogs(): string {
  return logBuffer
    .map((e) => {
      const line = `[${e.ts}] [${e.scope}] ${e.msg}`;
      if (e.data === undefined) return line;
      try {
        return `${line} ${JSON.stringify(e.data)}`;
      } catch {
        return `${line} [unserializable]`;
      }
    })
    .join("\n");
}

window.__fluxDebugLogs = logBuffer;
window.__fluxDumpLogs = () => {
  const text = dumpLogs();
  navigator.clipboard.writeText(text).then(
    () => console.log(`Copied ${logBuffer.length} log entries to clipboard.`),
    () => console.log(text),
  );
  return `${logBuffer.length} entries`;
};
