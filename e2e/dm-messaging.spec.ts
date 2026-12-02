import { test, expect } from "@playwright/test";
import { sendMessage, waitForAppReady, waitForMessage, withTwoUsers, otherMemberAvatar } from "./helpers";

test.describe("DM Messaging UI", () => {
  test.describe.configure({ mode: "serial" });

  test("an encrypted DM reaches the other member", async ({ browser }) => {
    await withTwoUsers(browser, "dmSend", async (alice, bob) => {
      await otherMemberAvatar(alice.page).click({ button: "right" });
      await alice.page.locator(".user-card .user-card-dm-btn").first().click();
      await expect(alice.page.locator(".dm-chat-title")).toContainText(bob.user.username, { timeout: 5000 });

      const text = `DM hello ${Date.now()}`;
      await sendMessage(alice.page, text);
      await waitForMessage(alice.page, text);

      await bob.page.reload();
      await waitForAppReady(bob.page);
      await otherMemberAvatar(bob.page).click();
      await expect(bob.page.locator(".dm-chat-title")).toContainText(alice.user.username, { timeout: 5000 });
      await waitForMessage(bob.page, text, 10000);
    });
  });

  test("DM history is still readable after a reload", async ({ browser }) => {
    await withTwoUsers(browser, "dmKeep", async (alice, bob) => {
      await otherMemberAvatar(alice.page).click();
      await expect(alice.page.locator(".dm-chat-title")).toContainText(bob.user.username, { timeout: 5000 });

      const text = `DM persist ${Date.now()}`;
      await sendMessage(alice.page, text);
      await waitForMessage(alice.page, text);

      await alice.page.reload();
      await waitForAppReady(alice.page);
      await otherMemberAvatar(alice.page).click();
      await waitForMessage(alice.page, text, 10000);
    });
  });
});
