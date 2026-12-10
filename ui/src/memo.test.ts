import { describe, expect, it } from "vitest";
import { normalizeTags, parseMemo, serializeMemo, sniffImage, textToCopy, titleOf } from "./memo";

describe("memo", () => {
  it("タイトル", () => {
    expect(titleOf("\n\n## 決済の  リトライ\n詳細")).toBe("決済の リトライ");
    expect(titleOf("- 箇条書き")).toBe("箇条書き");
    expect(titleOf("")).toBe("無題");
    expect(titleOf("#")).toBe("無題");
    expect([...titleOf("あ".repeat(50))].length).toBe(41);
  });

  it("コピーする文字列", () => {
    expect(textToCopy("\n  \n本文\n  続き  \n\n")).toBe("本文\n  続き");
    expect(textToCopy(" \n")).toBe("");
  });

  it("画像の形式", () => {
    expect(sniffImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImage(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("hello"))).toBeNull();
  });

  it("タグを整える", () => {
    expect(normalizeTags(["#あとで", " 調査  中 ", "あとで", ""])).toEqual(["あとで", "調査 中"]);
  });

  it("先頭の欄", () => {
    expect(parseMemo("本文だけ")).toEqual({ tags: [], archived: false, extra: [], body: "本文だけ" });
    expect(parseMemo('---\ntags: ["a, b", "c"]\narchived: true\n---\n本文')).toEqual({ tags: ["a, b", "c"], archived: true, extra: [], body: "本文" });
    expect(parseMemo("---\ntags: x, 'y'\n---")).toMatchObject({ tags: ["x", "y"], body: "" });
    // 閉じていない、閉じの後ろに文字がある、は欄とみなさない
    expect(parseMemo("---\n区切り線のつもり").body).toBe("---\n区切り線のつもり");
    expect(parseMemo("---\na: 1\n----\n本文").body).toBe("---\na: 1\n----\n本文");
  });

  it("書き戻すと同じものが読める", () => {
    for (const m of [
      { tags: [], archived: false, extra: [], body: "ふつう" },
      { tags: ["あとで"], archived: false, extra: [], body: "" },
      { tags: [], archived: true, extra: ["memo: x"], body: "本文\n" },
      { tags: [], archived: false, extra: [], body: "---\n区切りで始まる" },
    ]) {
      expect(parseMemo(serializeMemo(m))).toEqual(m);
    }
    expect(serializeMemo({ tags: [], archived: false, extra: [], body: "ふつう" })).toBe("ふつう");
  });
});
