import { describe, expect, it } from "vitest";
import { fullTime, shortTime } from "./dom";

describe("shortTime", () => {
  const now = new Date(2026, 10, 30, 15, 0).getTime();
  it("今日なら時刻", () => {
    expect(shortTime(new Date(2026, 10, 30, 9, 5).getTime(), now)).toBe("09:05");
  });
  it("今日以外は月日", () => {
    expect(shortTime(new Date(2026, 10, 29, 23, 59).getTime(), now)).toBe("11/29");
    expect(shortTime(new Date(2026, 0, 3, 12, 0).getTime(), now)).toBe("01/03");
  });
  it("去年以前は年も付ける", () => {
    expect(shortTime(new Date(2025, 10, 30, 12, 0).getTime(), now)).toBe("2025/11/30");
  });
  it("詳細は秒まで", () => {
    expect(fullTime(new Date(2026, 10, 30, 9, 5, 7).getTime())).toBe("2026/11/30 09:05:07");
  });
});
