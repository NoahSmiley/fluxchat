import { describe, it, expect } from "vitest";
import { answerHtml, checkPoll, chosenBy, pollStatus, share, timeLeft } from "@/components/chat/polls/pollText.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("poll text", () => {
  it("says how long is left in the unit that reads best", () => {
    expect(timeLeft(168 * HOUR)).toBe("7 days left");
    expect(timeLeft(72 * HOUR - 1)).toBe("3 days left");
    expect(timeLeft(36 * HOUR)).toBe("2 days left");
    expect(timeLeft(24 * HOUR)).toBe("24 hours left");
    expect(timeLeft(3 * HOUR + 10 * MINUTE)).toBe("3 hours left");
    expect(timeLeft(HOUR)).toBe("1 hour left");
    expect(timeLeft(59.5 * MINUTE)).toBe("59 minutes left");
    expect(timeLeft(90_000)).toBe("2 minutes left");
    expect(timeLeft(5_000)).toBe("1 minute left");
  });

  it("the line under a poll: votes and time, or that it ended", () => {
    expect(pollStatus({ voterCount: 12 }, false, 3 * HOUR)).toBe("12 votes · 3 hours left");
    expect(pollStatus({ voterCount: 1 }, false, 3 * HOUR)).toBe("1 vote · 3 hours left");
    expect(pollStatus({ voterCount: 0 }, false, 3 * HOUR)).toBe("0 votes · 3 hours left");
    expect(pollStatus({ voterCount: 12 }, true, 0)).toBe("Ended · 12 votes");
  });

  it("shares are of the people who voted", () => {
    expect(share(1, 3)).toBe(33);
    expect(share(2, 3)).toBe(67);
    expect(share(0, 0)).toBe(0);
    // Multiple choice: shares can add up past 100.
    expect(share(3, 3)).toBe(100);
  });

  it("names who chose an answer, you first", () => {
    const nameOf = (id: string) => id;
    expect(chosenBy(["maya"], nameOf, "tim")).toBe("maya");
    expect(chosenBy(["maya", "tim"], nameOf, "tim")).toBe("You and maya");
    expect(chosenBy(["a", "b", "c"], nameOf)).toBe("a, b and c");
    expect(chosenBy(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], nameOf)).toBe("a, b, c, d, e, f, g and 3 more");
  });

  it("answers are text, with emoji as images", () => {
    expect(answerHtml("<b>Pizza</b> 🍕")).toMatch(/^&lt;b&gt;Pizza&lt;\/b&gt; <img [^>]*src="\/emoji\/1f355\.svg"/);
  });

  it("checks a poll as the server does", () => {
    expect(checkPoll("Movie night?", ["Friday", "Saturday"])).toEqual({ ok: true, answers: ["Friday", "Saturday"], repeats: [], error: null });
    expect(checkPoll("  ", ["Friday", "Saturday"]).ok).toBe(false);
    expect(checkPoll("Movie night?", ["Friday", "", " "]).ok).toBe(false);
    expect(checkPoll("Movie night?", ["Friday", "", "Sunday"])).toMatchObject({ ok: true, answers: ["Friday", "Sunday"] });
    expect(checkPoll("Movie night?", ["Yes", "yes ", "No", "YES"])).toMatchObject({
      ok: false, repeats: [1, 3], error: "Each answer can be given only once.",
    });
    expect(checkPoll("q".repeat(301), ["a", "b"])).toMatchObject({ ok: false, error: "Questions take up to 300 characters, answers up to 55." });
    expect(checkPoll("q", ["a".repeat(56), "b"]).ok).toBe(false);
    expect(checkPoll("q", Array.from({ length: 11 }, (_, i) => `${i}`)).ok).toBe(false);
  });
});
