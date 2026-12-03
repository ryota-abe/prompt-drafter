import { describe, expect, it } from "vitest";
import {
  EDITOR_FONTS,
  editorFontSizeCss,
  editorFontStack,
  editorLineHeightCss,
  normalizeDisplay,
  normalizeEditorFont,
  normalizeEditorFontSize,
  normalizeEditorLineHeight,
} from "./fonts";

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

  it("文字サイズは一覧の値だけを受け付け、既定と同じなら null にする", () => {
    expect(normalizeEditorFontSize(16)).toBe(16);
    expect(normalizeEditorFontSize("18")).toBe(18);
    expect(normalizeEditorFontSize(14)).toBeNull();
    expect(normalizeEditorFontSize(17)).toBeNull();
    expect(normalizeEditorFontSize("")).toBeNull();
    expect(editorFontSizeCss(null)).toBe("14px");
    expect(editorFontSizeCss(20)).toBe("20px");
    expect(editorFontSizeCss(999)).toBe("14px");
  });

  it("行の高さは一覧の値だけを受け付け、既定と同じなら null にする", () => {
    expect(normalizeEditorLineHeight(1.6)).toBe(1.6);
    expect(normalizeEditorLineHeight("2")).toBe(2);
    expect(normalizeEditorLineHeight(1.4)).toBeNull();
    expect(normalizeEditorLineHeight("1.40")).toBeNull();
    expect(normalizeEditorLineHeight(1.5)).toBeNull();
    expect(normalizeEditorLineHeight("1; color: red")).toBeNull();
    expect(normalizeEditorLineHeight("")).toBeNull();
    expect(editorLineHeightCss(null)).toBe("1.4");
    expect(editorLineHeightCss(1.6)).toBe("1.6");
    expect(editorLineHeightCss(9)).toBe("1.4");
  });

  it("バックエンドから来た値をまとめて正規化する", () => {
    expect(normalizeDisplay({ editorFont: "Meiryo", editorFontSize: 99, editorLineHeight: 1.6 })).toEqual({
      editorFont: "Meiryo",
      editorFontSize: null,
      editorLineHeight: 1.6,
    });
    expect(normalizeDisplay(null)).toEqual({ editorFont: null, editorFontSize: null, editorLineHeight: null });
  });
});
