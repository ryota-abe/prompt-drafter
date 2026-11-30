import { describe, expect, it } from "vitest";
import { EDITOR_FONTS, editorFontStack, normalizeEditorFont } from "./fonts";

describe("fonts", () => {
  it("選んだフォントのあとに既定の並びを付ける", () => {
    expect(editorFontStack("Meiryo")).toBe('"Meiryo", var(--sans)');
  });

  it("未設定や一覧にない値は既定にする", () => {
    expect(editorFontStack(null)).toBe("var(--sans)");
    expect(editorFontStack("")).toBe("var(--sans)");
    expect(editorFontStack('Evil", x')).toBe("var(--sans)");
    expect(normalizeEditorFont("Comic Sans MS")).toBeNull();
  });

  it("一覧の名前に引用符を含めない（CSS の値を壊さないように）", () => {
    for (const f of EDITOR_FONTS) expect(f.family).not.toMatch(/["'\\;]/);
  });
});
