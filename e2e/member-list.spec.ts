import { test, expect } from "@playwright/test";
import { uniqueUser, registerUser, withTwoUsers, otherMemberAvatar } from "./helpers";

test.describe("Member List", () => {
  test.describe.configure({ mode: "serial" });

  test("member list shows server members", async ({ page }) => {
    await registerUser(page, uniqueUser("memlist"));
    await expect(page.locator(".sidebar-member-avatar.sticky-self")).toBeVisible({ timeout: 5000 });
  });

  test("right-clicking a member opens their card", async ({ browser }) => {
    await withTwoUsers(browser, "card", async (alice, bob) => {
      await otherMemberAvatar(alice.page).click({ button: "right" });

      const card = alice.page.locator(".user-card").first();
      await expect(card.locator(".user-card-name")).toContainText(bob.user.username, { timeout: 3000 });
      await expect(card.locator(".user-card-dm-btn")).toBeVisible();
    });
  });

  test("the card's Message button opens a DM", async ({ browser }) => {
    await withTwoUsers(browser, "dmcard", async (alice, bob) => {
      await otherMemberAvatar(alice.page).click({ button: "right" });
      await alice.page.locator(".user-card .user-card-dm-btn").first().click();

      await expect(alice.page.locator(".dm-chat-title")).toContainText(bob.user.username, { timeout: 5000 });
      await expect(alice.page.locator(".user-card")).not.toBeVisible();
    });
  });

  test("clicking outside the card closes it", async ({ browser }) => {
    await withTwoUsers(browser, "close", async (alice) => {
      await otherMemberAvatar(alice.page).click({ button: "right" });
      await expect(alice.page.locator(".user-card").first()).toBeVisible({ timeout: 3000 });

      await alice.page.locator(".main-content").first().click({ position: { x: 10, y: 10 } });
      await expect(alice.page.locator(".user-card")).not.toBeVisible({ timeout: 3000 });
    });
  });
});
