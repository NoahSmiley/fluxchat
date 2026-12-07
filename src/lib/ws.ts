import type { WSClientEvent, WSServerEvent } from "@/types/shared.js";
import { getGatewayUrl } from "./serverUrl.js";
import { getStoredToken } from "./api/index.js";
import { dbg } from "./debug.js";

const HEARTBEAT_INTERVAL_MS = 30_000;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;

const QUIET_EVENTS = new Set<string>(["presence", "typing", "voice_state", "activity_update"]);
const QUIET_SENDS = new Set<string>(["ping", "typing_start", "typing_stop", "update_activity"]);

type EventHandler = (event: WSServerEvent) => void;

/**
 * Where the gateway is: `idle` before connect() and after disconnect(), `connecting` until the
 * first socket opens, `open`, and `down` from a socket closing (or never opening) until the next
 * one opens. Nothing sent while it isn't open goes out.
 */
export type GatewayStatus = "idle" | "connecting" | "open" | "down";

class FluxWebSocket {
  private ws: WebSocket | null = null;
  private handlers = new Set<EventHandler>();
  private connectHandlers = new Set<() => void>();
  private statusHandlers = new Set<() => void>();
  private status: GatewayStatus = "idle";
  private reconnectDelay = RECONNECT_BASE_DELAY_MS;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private shouldReconnect = true;

  private setStatus(status: GatewayStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const handler of this.statusHandlers) handler();
  }

  connect() {
    if (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING) return;

    this.shouldReconnect = true;
    // A retry after a drop stays down until it opens.
    if (this.status === "idle") this.setStatus("connecting");
    let url = getGatewayUrl();
    const token = getStoredToken();
    if (token) {
      url += `${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
    }
    dbg("ws", `connect ${url.replace(/token=[^&]+/, "token=***")}`);
    const ws = new WebSocket(url);
    this.ws = ws;

    // Every callback checks `this.ws !== ws`: a newer connect() (e.g. a StrictMode
    // remount) may have replaced this socket, and the orphan must stay inert.
    ws.onopen = () => {
      if (this.ws !== ws) return;
      dbg("ws", "connected");
      this.reconnectDelay = RECONNECT_BASE_DELAY_MS;
      this.heartbeatTimer = setInterval(() => this.send({ type: "ping" }), HEARTBEAT_INTERVAL_MS);
      this.setStatus("open");
      for (const handler of this.connectHandlers) handler();
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let event: WSServerEvent;
      try {
        event = JSON.parse(e.data);
      } catch {
        dbg("ws", "recv malformed message", String(e.data).slice(0, 200));
        return;
      }
      dbg("ws", `recv ${event.type}`, QUIET_EVENTS.has(event.type) ? undefined : event);
      for (const handler of this.handlers) handler(event);
    };

    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      dbg("ws", `closed code=${e.code} reason=${e.reason} clean=${e.wasClean}`);
      clearInterval(this.heartbeatTimer);
      if (!this.shouldReconnect) return;
      this.setStatus("down");
      dbg("ws", `reconnecting in ${this.reconnectDelay}ms`);
      this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_DELAY_MS);
    };

    ws.onerror = (e) => {
      if (this.ws !== ws) return;
      dbg("ws", "error", e);
      ws.close();
    };
  }

  disconnect() {
    this.shouldReconnect = false;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    if (this.ws) {
      // Closing a CONNECTING socket logs a browser error; dropping the reference is enough.
      if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
      this.ws = null;
    }
    this.setStatus("idle");
  }

  /** Sends the event if the socket is open. Returns whether it went out. */
  send(event: WSClientEvent): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      dbg("ws", `send DROPPED (not open) ${event.type}`, { readyState: this.ws?.readyState });
      return false;
    }
    if (!QUIET_SENDS.has(event.type)) dbg("ws", `send ${event.type}`, event);
    this.ws.send(JSON.stringify(event));
    return true;
  }

  on(handler: EventHandler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onConnect(handler: () => void) {
    this.connectHandlers.add(handler);
    return () => this.connectHandlers.delete(handler);
  }

  // Bound, so React's useSyncExternalStore can take them as they are.
  getStatus = (): GatewayStatus => this.status;

  /** Called whenever the status changes; returns the unsubscribe. */
  onStatus = (handler: () => void) => {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  };
}

export const gateway = new FluxWebSocket();
