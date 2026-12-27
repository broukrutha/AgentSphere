import { describe, expect, it } from "vitest";
import { timeAgo } from "@/lib/time";

const now = new Date(2026, 11, 25, 15, 0, 0);
const say = (...at: [number, number, number, number, number, number?]) => timeAgo(new Date(...at), now, "en-GB");

describe("timeAgo", () => {
  it("gets less exact the longer ago it was", () => {
    expect(say(2026, 11, 25, 14, 59, 30)).toBe("Just now");
    expect(say(2026, 11, 25, 14, 48)).toBe("12 min ago");
    expect(say(2026, 11, 25, 9, 5)).toBe("Today, 09:05");
    expect(say(2026, 11, 24, 23, 59)).toBe("Yesterday, 23:59");
    expect(say(2026, 11, 3, 14, 20)).toBe("3 Dec, 14:20");
    expect(say(2025, 11, 31, 14, 20)).toBe("31 Dec 2025");
  });

  it("copes with a clock that is behind the server's, and with no date", () => {
    expect(say(2026, 11, 25, 15, 0, 20)).toBe("Just now");
    expect(say(2026, 11, 25, 15, 5)).toBe("Today, 15:05");
    expect(timeAgo("not a date", now)).toBe("");
  });
});
