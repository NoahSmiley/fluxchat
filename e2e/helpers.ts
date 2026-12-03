import type { Browser, Locator, Page } from "@playwright/test";

const API_BASE = `http://127.0.0.1:${process.env.CI ? "3001" : "3002"}`;

export interface TestUser {
  email: string;
  username: string;
}

let userCounter = 0;

export function uniqueUser(prefix = "user"): TestUser {
  userCounter++;
  const id = `${prefix}${userCounter}_${Date.now()}`;
  return { email: `${id}@test.com`, username: id.slice(0, 20) };
}

/**
 * Sign-in is SSO-only, so tests use the server's test-signup route (enabled because the
 * e2e auth secret contains "e2e"). It creates the user, joins them to the default server
 * and returns a session; for an existing email it just returns a new session.
 */
async function testSignup(user: TestUser): Promise<{ token: string; userId: string } | null> {
  try {
    const res = await fetch(`${API_BASE}/api/auth/test-signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(user),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return { token: data.token, userId: data.user.id };
  } catch {
    return null;
  }
}

// On a fresh database the first account creates and owns the default server. Signing this
// one up first lets it promote every test user to admin, so tests can manage channels.
const SERVER_OWNER: TestUser = { email: "e2e-admin@test.com", username: "e2e_admin" };
let ownerToken: Promise<string | null> | undefined;

function serverOwnerToken() {
  ownerToken ??= testSignup(SERVER_OWNER).then((session) => session?.token ?? null);
  return ownerToken;
}

async function promoteToAdmin(userId: string) {
  const token = await serverOwnerToken();
  if (!token) return;
  await fetch(`${API_BASE}/api/members/${userId}/role`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ role: "admin" }),
  }).catch(() => {});
}

async function openAppWithSession(page: Page, token: string | undefined) {
  await page.goto("/");
  if (token) {
    await page.evaluate((t) => localStorage.setItem("flux-session-token", t), token);
    await page.reload();
  }
  await page.locator(".server-sidebar").first().waitFor({ state: "visible", timeout: 15000 });
  await page.waitForTimeout(500);
}

/** Signs up a new user, opens the app as them, and makes them a server admin. Returns their id. */
export async function registerUser(page: Page, user: TestUser): Promise<string | null> {
  await serverOwnerToken();
  const session = await testSignup(user);
  await openAppWithSession(page, session?.token);
  if (!session) return null;
  await promoteToAdmin(session.userId);
  return session.userId;
}

export interface SignedInUser {
  page: Page;
  user: TestUser;
}

/**
 * Signs two new users up in separate browser contexts and runs `body` with both. The first
 * page reloads once the second user exists: test-signup doesn't announce new members over
 * the gateway (the SSO path does), so that is how the first sidebar learns about them.
 */
export async function withTwoUsers(
  browser: Browser,
  prefix: string,
  body: (first: SignedInUser, second: SignedInUser) => Promise<void>,
) {
  const contexts = [await browser.newContext(), await browser.newContext()];
  try {
    const [first, second] = await Promise.all(
      contexts.map(async (context, i) => ({ page: await context.newPage(), user: uniqueUser(`${prefix}${i + 1}`) })),
    );
    await registerUser(first.page, first.user);
    await registerUser(second.page, second.user);
    await first.page.reload();
    await waitForAppReady(first.page);
    await body(first, second);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
}

/**
 * The first avatar in the server sidebar that isn't you. The sidebar lists you, then online
 * members, then offline ones; in a two-user test that is the other user.
 */
export function otherMemberAvatar(page: Page): Locator {
  return page.locator(".sidebar-member-avatar:not(.sticky-self)").first();
}

/** Opens the app as an existing user. */
export async function loginUser(page: Page, user: TestUser) {
  const session = await testSignup(user);
  await openAppWithSession(page, session?.token);
}

export async function waitForAppReady(page: Page, timeout = 10000) {
  await page.locator(".channel-sidebar").first().waitFor({ state: "visible", timeout });
}

/**
 * Creates a top-level channel through the Create Channel modal, opened from the sidebar's
 * floating button. (The Games header has a Create Channel button too; it nests the new
 * channel inside the Games category.)
 */
export async function createChannel(page: Page, channelName: string, type: "text" | "category" = "text") {
  await page.locator(".channel-add-floating-btn").click();
  await page.waitForTimeout(500);
  if (type === "category") {
    await page.locator('[role="dialog"] [role="radio"]:has-text("Category")').click();
  }
  await page.locator('[role="dialog"] input').fill(channelName);
  await page.locator('[role="dialog"] button[type="submit"]').click();
  await page.waitForTimeout(1000);
}

/** Calls the API from the page as its signed-in user; null when the request fails. */
export async function apiRequest<T>(page: Page, path: string, init: { method?: string; body?: unknown } = {}): Promise<T | null> {
  return page.evaluate(async ({ path, method, body }) => {
    const token = localStorage.getItem("flux-session-token");
    const res = await fetch(`/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = res.ok ? await res.text() : "";
    return text ? JSON.parse(text) : null;
  }, { path, method: init.method ?? "GET", body: init.body });
}

/** Creates a channel through the API, in the user's first server. */
export async function createChannelViaAPI(
  page: Page,
  name: string,
  type: "text" | "voice" | "category" = "text",
  options: { parentId?: string; isRoom?: boolean } = {},
) {
  const servers = await apiRequest<{ id: string }[]>(page, "/servers");
  const serverId = servers?.[0]?.id;
  if (!serverId) return null;
  return apiRequest<{ id: string; name: string }>(page, `/servers/${serverId}/channels`, { method: "POST", body: { name, type, ...options } });
}

export async function selectChannel(page: Page, channelName: string) {
  await page.locator(`.channel-item:has-text("${channelName}")`).first().click();
  await page.waitForTimeout(500);
}

/** Types a message into the composer and sends it with Enter. */
export async function sendMessage(page: Page, text: string) {
  const input = page.locator('[data-testid="message-input"], input.message-input').first();
  await input.click();
  await input.pressSequentially(text, { delay: 20 });
  await input.press("Enter");
  await page.waitForTimeout(500);
}

export async function waitForMessage(page: Page, text: string, timeout = 5000) {
  await page.locator(`text=${text}`).first().waitFor({ timeout });
}

export async function openSettings(page: Page) {
  await page.locator('button[title="User Settings"]').click();
  await page.waitForTimeout(500);
}

export async function closeSettings(page: Page) {
  await page.locator('.settings-header button[aria-label="Close"]').click();
  await page.waitForTimeout(300);
}

/** Server settings live in the settings modal, starting at the Overview tab. */
export async function openServerSettings(page: Page) {
  await openSettings(page);
  await navigateToSettingsTab(page, "Overview");
}

/** Assumes the settings modal is open. */
export async function navigateToSettingsTab(page: Page, tabName: string) {
  await page.locator(`.settings-nav-item:has-text("${tabName}")`).click();
  await page.waitForTimeout(300);
}

/** Right-clicks and returns the context menu that opens (portalled to <body>). */
export async function rightClickElement(page: Page, locator: Locator) {
  await locator.click({ button: "right" });
  await page.waitForTimeout(300);
  return page.locator(".context-menu").first();
}
