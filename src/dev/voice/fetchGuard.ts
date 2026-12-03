import { LOCAL_ID, QUEUE, SESSION, SOUNDS } from "./fixtureData.js";

/**
 * Answers every /api request on the voice fixture page itself: fixture data for the reads the call
 * screens make, a refusal for anything else. Imported first, so it is in place before any store
 * module runs. Nothing on the fixture page reaches the server.
 */
const realFetch = window.fetch.bind(window);

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (!url.pathname.startsWith("/api/")) return realFetch(input, init);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (method === "GET" && url.pathname === "/api/auth/get-session") return json({ user: { id: LOCAL_ID, username: LOCAL_ID } });
  if (method === "GET" && /\/servers\/[^/]+\/soundboard$/.test(url.pathname)) return json(SOUNDS);
  if (method === "GET" && url.pathname.includes("/listening")) return json({ session: SESSION, queue: QUEUE });
  if (/\/soundboard\/[^/]+\/favorite$/.test(url.pathname)) return new Response(null, { status: 204 });
  return json({ error: "The voice fixture never talks to the server" }, 503);
};
