import { test, expect } from "@playwright/test";
import { uniqueUser, registerUser, loginUser } from "./helpers";

test.describe("Authentication", () => {
  test("a new user lands on the main view", async ({ page }) => {
    const user = uniqueUser("newuser");
    await registerUser(page, user);

    // Should be on main app view (not login/register)
    await expect(page).not.toHaveURL(/login|register/);
    // The main layout should be visible (has server sidebar)
    await expect(page.locator(".server-sidebar").first()).toBeVisible({ timeout: 10000 });
  });

  test("signed-out visitors see the SSO sign-in page", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".auth-btn-sign-in")).toHaveText("Sign in with Athion", { timeout: 10000 });
  });

  test("sign-in with valid credentials", async ({ page }) => {
    const user = uniqueUser("signin");
    await registerUser(page, user);

    // Clear session
    await page.evaluate(() => {
      localStorage.removeItem("flux-session-token");
    });

    await loginUser(page, user);
    await expect(page).not.toHaveURL(/login|register/);
    await expect(page.locator(".server-sidebar").first()).toBeVisible({ timeout: 10000 });
  });

  test("sign-out returns to login page", async ({ page }) => {
    const user = uniqueUser("signout");
    await registerUser(page, user);

    // Open settings modal
    await page.locator('button[title="User Settings"]').click();
    await page.waitForTimeout(500);

    // The Profile tab is shown by default and has a "Sign Out" button
    await page.locator('button:has-text("Sign Out")').click();
    await page.waitForTimeout(1000);

    // Should be back on login page (SSO page shows "Sign in with Athion")
    await expect(page.locator('button:has-text("Sign in")').first()).toBeVisible({ timeout: 10000 });
  });

  test("session persists after page reload", async ({ page }) => {
    const user = uniqueUser("persist");
    await registerUser(page, user);

    await page.reload();
    await page.waitForTimeout(2000);

    // Should still be on main view (not redirected to login)
    await expect(page).not.toHaveURL(/login|register/);
    await expect(page.locator(".server-sidebar").first()).toBeVisible({ timeout: 10000 });
  });
});
