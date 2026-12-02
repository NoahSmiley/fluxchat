import { test, expect } from "@playwright/test";
import { uniqueUser, registerUser, apiRequest, withTwoUsers, otherMemberAvatar } from "./helpers";

test.describe("Direct Messaging", () => {
  test("a DM opened through the API is listed for its opener", async ({ browser }) => {
    await withTwoUsers(browser, "dmApi", async (alice, bob) => {
      const bobId = (await apiRequest<{ user: { id: string } }>(bob.page, "/auth/get-session"))?.user.id;
      expect(bobId).toBeTruthy();

      await apiRequest(alice.page, "/dms", { method: "POST", body: { userId: bobId } });
      const dms = await apiRequest<{ otherUser: { id: string } }[]>(alice.page, "/dms");
      expect(dms?.some((dm) => dm.otherUser.id === bobId)).toBe(true);
    });
  });

  test("clicking a member avatar in the sidebar opens a DM with them", async ({ browser }) => {
    await withTwoUsers(browser, "dmClick", async (alice, bob) => {
      await otherMemberAvatar(alice.page).click();
      await expect(alice.page.locator(".dm-chat-title")).toContainText(bob.user.username, { timeout: 5000 });
    });
  });

  test("the Flux logo returns from a DM to the server view", async ({ page }) => {
    await registerUser(page, uniqueUser("dmBack"));

    await page.locator(".sidebar-member-avatar").first().click();
    await page.waitForTimeout(1000);
    await page.locator(".server-sidebar-logo").first().click();

    await expect(page.locator(".channel-sidebar").first()).toBeVisible({ timeout: 5000 });
  });
});
