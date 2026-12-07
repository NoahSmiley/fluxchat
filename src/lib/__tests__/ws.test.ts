import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const session = vi.hoisted(() => ({ token: null as string | null }));

vi.mock("@/lib/serverUrl.js", () => ({ getGatewayUrl: () => "ws://localhost:3001/gateway" }));
vi.mock("@/lib/api/index.js", () => ({ getStoredToken: () => session.token }));
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  url: string;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.drop(1000);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(event: unknown) {
    this.onmessage?.({ data: typeof event === "string" ? event : JSON.stringify(event) });
  }

  drop(code = 1006) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason: "", wasClean: code === 1000 });
  }

  fail() {
    this.onerror?.(new Event("error"));
  }
}

const sockets = () => MockWebSocket.instances;
const latest = () => MockWebSocket.instances[MockWebSocket.instances.length - 1];

let gateway: (typeof import("@/lib/ws.js"))["gateway"];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  MockWebSocket.instances = [];
  session.token = null;
  vi.resetModules();
  ({ gateway } = await import("@/lib/ws.js"));
});

afterEach(() => {
  gateway.disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("gateway connection", () => {
  it("connects to the gateway URL, passing the session token", () => {
    session.token = "abc def";
    gateway.connect();
    expect(latest().url).toBe("ws://localhost:3001/gateway?token=abc%20def");
  });

  it("connects without a token when signed out", () => {
    gateway.connect();
    expect(latest().url).toBe("ws://localhost:3001/gateway");
  });

  it("keeps a single socket while one is connecting or open", () => {
    gateway.connect();
    gateway.connect();
    latest().open();
    gateway.connect();
    expect(sockets()).toHaveLength(1);
  });

  it("runs connect handlers on each successful connection", () => {
    const onConnect = vi.fn();
    gateway.onConnect(onConnect);
    gateway.connect();
    expect(onConnect).not.toHaveBeenCalled();

    latest().open();
    latest().drop();
    vi.advanceTimersByTime(1_000);
    latest().open();
    expect(onConnect).toHaveBeenCalledTimes(2);
  });
});

describe("gateway status", () => {
  it("goes from connecting to open, is down from a drop until a retry opens, and idle after disconnect", () => {
    const seen: string[] = [];
    gateway.onStatus(() => seen.push(gateway.getStatus()));
    expect(gateway.getStatus()).toBe("idle");

    gateway.connect();
    latest().open();
    latest().drop();
    vi.advanceTimersByTime(1_000);
    expect(gateway.getStatus()).toBe("down");
    latest().open();
    gateway.disconnect();

    expect(seen).toEqual(["connecting", "open", "down", "open", "idle"]);
  });

  it("is down when the first socket never opens", () => {
    gateway.connect();
    latest().drop();
    expect(gateway.getStatus()).toBe("down");
  });

  it("stops telling a handler once it unsubscribes", () => {
    const handler = vi.fn();
    const unsubscribe = gateway.onStatus(handler);
    gateway.connect();
    unsubscribe();
    latest().open();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("gateway messages", () => {
  it("sends JSON only while the socket is open, and says whether it went out", () => {
    expect(gateway.send({ type: "ping" })).toBe(false);
    gateway.connect();
    expect(gateway.send({ type: "ping" })).toBe(false);
    expect(latest().sent).toEqual([]);

    latest().open();
    expect(gateway.send({ type: "typing_start", channelId: "ch1" })).toBe(true);
    expect(latest().sent).toEqual([{ type: "typing_start", channelId: "ch1" }]);

    latest().drop();
    expect(gateway.send({ type: "send_message", channelId: "ch1", content: "lost?" })).toBe(false);
  });

  it("dispatches server events to handlers until they unsubscribe", () => {
    const handler = vi.fn();
    const unsubscribe = gateway.on(handler);
    gateway.connect();
    latest().open();

    latest().receive({ type: "presence", userId: "u1", status: "online" });
    expect(handler).toHaveBeenCalledWith({ type: "presence", userId: "u1", status: "online" });

    unsubscribe();
    latest().receive({ type: "presence", userId: "u1", status: "idle" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("skips malformed frames", () => {
    const handler = vi.fn();
    gateway.on(handler);
    gateway.connect();
    latest().open();

    expect(() => latest().receive("{not json")).not.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });

  it("pings every 30 seconds while connected", () => {
    gateway.connect();
    const socket = latest();
    socket.open();

    vi.advanceTimersByTime(30_000);
    expect(socket.sent).toEqual([{ type: "ping" }]);

    socket.drop();
    vi.advanceTimersByTime(30_000);
    expect(socket.sent).toHaveLength(1);
  });
});

describe("gateway reconnection", () => {
  it("backs off exponentially, resetting after a successful connection", () => {
    gateway.connect();
    latest().drop();
    vi.advanceTimersByTime(999);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);

    latest().drop();
    vi.advanceTimersByTime(1_999);
    expect(sockets()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(3);

    latest().open();
    latest().drop();
    vi.advanceTimersByTime(1_000);
    expect(sockets()).toHaveLength(4);
  });

  it("closes and retries after a socket error", () => {
    gateway.connect();
    latest().open();
    latest().fail();
    expect(latest().readyState).toBe(MockWebSocket.CLOSED);

    vi.advanceTimersByTime(1_000);
    expect(sockets()).toHaveLength(2);
  });

  it("stops reconnecting after disconnect", () => {
    gateway.connect();
    latest().open();
    gateway.disconnect();

    vi.advanceTimersByTime(60_000);
    expect(sockets()).toHaveLength(1);
  });

  it("ignores a socket it has replaced", () => {
    const handler = vi.fn();
    const onConnect = vi.fn();
    gateway.on(handler);
    gateway.onConnect(onConnect);

    gateway.connect();
    const orphan = latest();
    gateway.disconnect();
    gateway.connect();

    orphan.open();
    orphan.receive({ type: "presence", userId: "u1", status: "online" });
    orphan.drop();
    vi.advanceTimersByTime(60_000);

    expect(onConnect).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(sockets()).toHaveLength(2);
  });
});
