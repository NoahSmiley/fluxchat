// Development launcher: runs LiveKit, the Rust backend and `tauri dev`, and serves a dashboard at
// http://localhost:9000 with their logs and start/stop/restart controls.
//
//   node scripts/launcher.mjs
//
// LiveKit runs from livekit-server/livekit-server(.exe) when that binary exists (download it from
// https://github.com/livekit/livekit/releases), otherwise from `livekit-server` on PATH.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DASHBOARD_PORT = 9000;
const DASHBOARD_HTML = readFileSync(join(ROOT, "scripts", "launcher.html"));
const IS_WINDOWS = process.platform === "win32";
const LOG_LIMIT = 2000;
const LOG_REPLAY = 200;
const KILL_GRACE_MS = 5000;

const localLivekit = join(ROOT, "livekit-server", IS_WINDOWS ? "livekit-server.exe" : "livekit-server");

const SERVICES = [
  {
    id: "livekit",
    name: "LiveKit",
    port: 7880,
    color: "#a855f7",
    command: existsSync(localLivekit) ? localLivekit : "livekit-server",
    args: ["--config", join(ROOT, "livekit-server", "livekit.yaml")],
  },
  {
    id: "backend",
    name: "Backend (Rust)",
    port: 3001,
    color: "#f59e0b",
    command: "cargo",
    args: ["run", "-p", "flux-server"],
  },
  {
    id: "tauri",
    name: "Tauri Dev",
    port: 1420,
    color: "#22c55e",
    command: "npx",
    args: ["tauri", "dev"],
  },
];

const services = new Map(
  SERVICES.map((definition) => [
    definition.id,
    {
      ...definition,
      status: "stopped", // stopped | running | stopping | crashed
      proc: null,
      startedAt: null,
      restarts: 0,
      exitCode: null,
      logs: [],
      afterExit: null,
    },
  ]),
);

// ── Dashboard broadcast ─────────────────────────────────────────────────────

const clients = new Set();

function broadcast(message) {
  const data = JSON.stringify(message);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

function describe(service) {
  const { id, name, port, color, status, startedAt, restarts, exitCode } = service;
  return { id, name, port, color, status, startedAt, restarts, exitCode, pid: service.proc?.pid ?? null };
}

function setStatus(service, status) {
  service.status = status;
  broadcast({ type: "status", service: describe(service) });
}

function addLog(service, stream, text) {
  const entry = { ts: Date.now(), stream, text };
  service.logs.push(entry);
  if (service.logs.length > LOG_LIMIT) service.logs.shift();
  broadcast({ type: "log", id: service.id, ...entry });
}

// ── Process management ──────────────────────────────────────────────────────

function start(service) {
  if (service.proc) return;

  const proc = spawn(service.command, service.args, {
    cwd: ROOT,
    env: { ...process.env, FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    // npx is a .cmd shim on Windows, which only runs through a shell.
    shell: IS_WINDOWS,
    windowsHide: true,
    // On Unix, give each service its own process group so stop() reaches cargo's and tauri's
    // children too (Windows uses taskkill /t for the same reason).
    detached: !IS_WINDOWS,
  });
  Object.assign(service, { proc, startedAt: Date.now(), exitCode: null });
  setStatus(service, "running");
  addLog(service, "system", `$ ${service.command} ${service.args.join(" ")}`);

  createInterface({ input: proc.stdout }).on("line", (line) => addLog(service, "stdout", line));
  createInterface({ input: proc.stderr }).on("line", (line) => addLog(service, "stderr", line));
  proc.on("error", (error) => addLog(service, "system", `failed to run: ${error.message}`));
  proc.on("close", (code, signal) => {
    const stopping = service.status === "stopping";
    Object.assign(service, { proc: null, exitCode: code });
    addLog(service, "system", signal ? `exited on ${signal}` : `exited with code ${code}`);
    setStatus(service, stopping || code === 0 ? "stopped" : "crashed");

    const afterExit = service.afterExit;
    service.afterExit = null;
    afterExit?.();
  });
}

function stop(service, afterExit = null) {
  const { proc } = service;
  if (!proc) {
    afterExit?.();
    return;
  }
  service.afterExit = afterExit;
  if (service.status === "stopping") return;
  setStatus(service, "stopping");

  if (proc.pid === undefined) return; // never spawned; "close" follows the "error" event
  if (IS_WINDOWS) {
    spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    return;
  }
  signalGroup(proc.pid, "SIGTERM");
  setTimeout(() => {
    if (service.proc === proc) signalGroup(proc.pid, "SIGKILL");
  }, KILL_GRACE_MS).unref();
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group already exited.
  }
}

function restart(service) {
  service.restarts += 1;
  stop(service, () => start(service));
}

function isListening(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const settle = (listening) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(1000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

async function health() {
  const entries = await Promise.all(
    [...services.values()].map(async (service) => [
      service.id,
      { ...describe(service), listening: service.proc ? await isListening(service.port) : false },
    ]),
  );
  return Object.fromEntries(entries);
}

setInterval(async () => {
  if (clients.size > 0) broadcast({ type: "health", services: await health() });
}, 5000);

// ── HTTP API and dashboard ──────────────────────────────────────────────────

const SERVICE_ACTIONS = new Map([
  ["/api/start", start],
  ["/api/stop", (service) => stop(service)],
  ["/api/restart", restart],
]);

async function readJson(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return JSON.parse(body || "{}");
}

const server = createServer(async (request, response) => {
  const reply = (status, body = "", type = "text/plain") => {
    response.writeHead(status, { "Content-Type": type });
    response.end(body);
  };
  const { pathname } = new URL(request.url, "http://localhost");

  if (request.method === "GET" && pathname === "/") {
    return reply(200, DASHBOARD_HTML, "text/html; charset=utf-8");
  }
  if (request.method === "GET" && pathname === "/api/health") {
    return reply(200, JSON.stringify(await health()), "application/json");
  }
  if (request.method !== "POST") return reply(404, "not found");

  if (pathname === "/api/start-all" || pathname === "/api/stop-all") {
    for (const service of services.values()) {
      if (pathname === "/api/start-all") start(service);
      else stop(service);
    }
    return reply(204);
  }

  const action = SERVICE_ACTIONS.get(pathname);
  if (!action) return reply(404, "not found");
  let id;
  try {
    ({ id } = await readJson(request));
  } catch {
    return reply(400, "body must be JSON like {\"id\": \"backend\"}");
  }
  const service = services.get(id);
  if (!service) return reply(404, `unknown service: ${id}`);
  action(service);
  reply(204);
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  clients.add(ws);
  ws.on("close", () => clients.delete(ws));
  ws.send(
    JSON.stringify({
      type: "snapshot",
      services: [...services.values()].map(describe),
      logs: Object.fromEntries([...services.values()].map((s) => [s.id, s.logs.slice(-LOG_REPLAY)])),
    }),
  );
});

server.listen(DASHBOARD_PORT, () => {
  console.log(`Flux launcher: http://localhost:${DASHBOARD_PORT}`);
  console.log(`Starting ${SERVICES.map((s) => s.name).join(", ")}`);
  for (const service of services.values()) start(service);
});

function shutdown() {
  console.log("Stopping all services...");
  const running = [...services.values()].filter((service) => service.proc);
  let remaining = running.length;
  if (remaining === 0) process.exit(0);
  for (const service of running) {
    stop(service, () => {
      remaining -= 1;
      if (remaining === 0) process.exit(0);
    });
  }
  setTimeout(() => process.exit(1), KILL_GRACE_MS + 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
