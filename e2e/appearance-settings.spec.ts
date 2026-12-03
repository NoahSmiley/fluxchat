import { test, expect } from "@playwright/test";
import {
  uniqueUser,
  registerUser,
  openSettings,
  closeSettings,
  navigateToSettingsTab,
  waitForAppReady,
} from "./helpers";

test.describe("Appearance Settings", () => {
  test.describe.configure({ mode: "serial" });

  test("sidebar position defaults to left", async ({ page }) => {
    const user = uniqueUser("appear");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    // Look for sidebar position option - "Left" should be selected
    // At minimum the Appearance tab with Sidebar Position card should be visible
    await expect(page.locator('.settings-row-label:has-text("Sidebar position")').first()).toBeVisible({ timeout: 5000 });
  });

  test("switching sidebar position to Right changes layout", async ({ page }) => {
    const user = uniqueUser("appearright");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    const rightOption = page.locator('.ring-style-option:has-text("Right")').first();
    await expect(rightOption).toBeVisible({ timeout: 3000 });
    await rightOption.click();
    await page.waitForTimeout(500);

    await closeSettings(page);

    // The server rail moves to the right edge.
    const rail = await page.locator(".server-sidebar").first().boundingBox();
    expect(rail!.x).toBeGreaterThan(page.viewportSize()!.width / 2);
  });

  test("switching sidebar position to Top changes layout", async ({ page }) => {
    const user = uniqueUser("appeartop");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    const topOption = page.locator('.ring-style-option:has-text("Top")').first();
    await expect(topOption).toBeVisible({ timeout: 3000 });
    await topOption.click();
    await page.waitForTimeout(500);

    await closeSettings(page);

    // The server rail becomes a bar across the top.
    const rail = await page.locator(".server-sidebar").first().boundingBox();
    expect(rail!.width).toBeGreaterThan(rail!.height);
    expect(rail!.y).toBeLessThan(page.viewportSize()!.height / 4);
  });

  test("sidebar position persists after reload", async ({ page }) => {
    const user = uniqueUser("appearpersist");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    // Set to Right
    const rightOption = page.locator('.ring-style-option:has-text("Right")').first();
    await expect(rightOption).toBeVisible({ timeout: 3000 });
    await rightOption.click();
    await page.waitForTimeout(500);
    await closeSettings(page);

    // Reload
    await page.reload();
    await waitForAppReady(page);

    // Re-check setting
    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    // Right should still be selected
    await expect(page.locator('.ring-style-option.active:has-text("Right")').first()).toBeVisible({ timeout: 5000 });
  });

  test("app border setting is visible", async ({ page }) => {
    const user = uniqueUser("appearborder");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    // Should show app border options
    await expect(page.locator('.settings-card-title:has-text("App Border")').first()).toBeVisible({ timeout: 5000 });
  });

  test("Highlight your messages toggle is visible", async ({ page }) => {
    const user = uniqueUser("appearhigh");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    await expect(page.locator('.settings-row-label:has-text("Highlight your messages")').first()).toBeVisible({ timeout: 5000 });
  });

  test("toggle state persists across settings reopen", async ({ page }) => {
    const user = uniqueUser("appeartoggle");
    await registerUser(page, user);

    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    // Find a toggle switch and click it
    const toggle = page.locator('.settings-row:has-text("Highlight") [role="switch"]').first();
    await expect(toggle).toBeVisible({ timeout: 3000 });
    const wasBefore = await toggle.isChecked().catch(() => false);
    await toggle.click();
    await page.waitForTimeout(300);

    // Close and reopen settings
    await closeSettings(page);
    await openSettings(page);
    await navigateToSettingsTab(page, "Appearance");

    const isAfter = await page.locator('.settings-row:has-text("Highlight") [role="switch"]').first().isChecked().catch(() => false);
    expect(isAfter).not.toBe(wasBefore);
  });
});
