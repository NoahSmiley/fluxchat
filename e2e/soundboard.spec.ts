import { test, expect } from "@playwright/test";
import { uniqueUser, registerUser, selectChannel, openServerSettings } from "./helpers";

test.describe("Soundboard", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeEach(async ({ page }) => {
    await registerUser(page, uniqueUser("sboard"));
  });

  test("soundboard panel is not visible on text channels", async ({ page }) => {
    await selectChannel(page, "general");
    await expect(page.locator('.soundboard-panel')).not.toBeVisible({ timeout: 2000 });
  });

  test("server settings has Soundboard tab for admin users", async ({ page }) => {
    await openServerSettings(page);
    await expect(page.locator('.settings-nav-item:has-text("Soundboard")').first()).toBeVisible({ timeout: 5000 });
  });

  test("soundboard tab in server settings shows management area", async ({ page }) => {
    await openServerSettings(page);
    await page.locator('.settings-nav-item:has-text("Soundboard")').click();
    await page.waitForTimeout(500);
    await expect(page.locator('.settings-content-title:has-text("Soundboard"), .settings-card-title:has-text("Soundboard")').first()).toBeVisible({ timeout: 3000 });
  });
});
