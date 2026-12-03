// エディタ本文の表示設定（フォント、文字サイズ、行の高さ）。
// フォントは一覧から選び、入っていないときは既定（--sans）で表示する。

export interface FontChoice {
  /** CSS の font-family に書く名前。保存する値もこれ */
  family: string;
  /** 一覧に出す名前 */
  label: string;
}

/** 表示設定。null は既定 */
export interface DisplaySettings {
  editorFont: string | null;
  editorFontSize: number | null;
  editorLineHeight: number | null;
}

/** Windows に標準で入っているフォントを中心にする（入っていなくても既定に戻るだけ） */
export const EDITOR_FONTS: FontChoice[] = [
  { family: "Yu Gothic", label: "游ゴシック" },
  { family: "Meiryo", label: "メイリオ" },
  { family: "BIZ UDPGothic", label: "BIZ UDPゴシック" },
  { family: "BIZ UDGothic", label: "BIZ UDゴシック（等幅）" },
  { family: "MS Gothic", label: "MS ゴシック（等幅）" },
  { family: "Yu Mincho", label: "游明朝" },
  { family: "BIZ UDMincho", label: "BIZ UD明朝" },
  { family: "Consolas", label: "Consolas（日本語は既定のフォント）" },
];

/** 文字サイズ（px）の選択肢 */
export const EDITOR_FONT_SIZES = [12, 13, 14, 15, 16, 18, 20, 22, 24];
export const DEFAULT_EDITOR_FONT_SIZE = 14;

/** 行の高さ（文字サイズの何倍か）の選択肢 */
export const EDITOR_LINE_HEIGHTS = [1.2, 1.4, 1.6, 1.8, 2, 2.2, 2.4];
export const DEFAULT_EDITOR_LINE_HEIGHT = 1.4;

/** 保存されている値を一覧の名前に直す。一覧にない値や空は既定（null）として扱う */
export function normalizeEditorFont(family: string | null | undefined): string | null {
  return EDITOR_FONTS.find((f) => f.family === family)?.family ?? null;
}

/** 一覧にない値や既定と同じ値は null（既定）にする */
export function normalizeEditorFontSize(size: number | string | null | undefined): number | null {
  if (size === null || size === undefined || size === "") return null;
  const n = Number(size);
  return EDITOR_FONT_SIZES.includes(n) && n !== DEFAULT_EDITOR_FONT_SIZE ? n : null;
}

/** 一覧にない値や既定と同じ値は null（既定）にする */
export function normalizeEditorLineHeight(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return EDITOR_LINE_HEIGHTS.includes(n) && n !== DEFAULT_EDITOR_LINE_HEIGHT ? n : null;
}

export function normalizeDisplay(s: Partial<DisplaySettings> | null | undefined): DisplaySettings {
  return {
    editorFont: normalizeEditorFont(s?.editorFont),
    editorFontSize: normalizeEditorFontSize(s?.editorFontSize),
    editorLineHeight: normalizeEditorLineHeight(s?.editorLineHeight),
  };
}

/** --editor-font に入れる値。選んだフォントのあとに既定の並びを付け、入っていなければそちらで表示する */
export function editorFontStack(family: string | null): string {
  const f = normalizeEditorFont(family);
  return f ? `"${f}", var(--sans)` : "var(--sans)";
}

export function editorFontSizeCss(size: number | null): string {
  return `${normalizeEditorFontSize(size) ?? DEFAULT_EDITOR_FONT_SIZE}px`;
}

export function editorLineHeightCss(value: number | null): string {
  return String(normalizeEditorLineHeight(value) ?? DEFAULT_EDITOR_LINE_HEIGHT);
}

export function applyDisplay(s: DisplaySettings, root: HTMLElement = document.documentElement) {
  root.style.setProperty("--editor-font", editorFontStack(s.editorFont));
  root.style.setProperty("--editor-font-size", editorFontSizeCss(s.editorFontSize));
  root.style.setProperty("--editor-line-height", editorLineHeightCss(s.editorLineHeight));
}
