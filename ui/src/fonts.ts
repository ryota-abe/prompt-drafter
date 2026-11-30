// エディタ本文のフォント。一覧から選び、入っていないときは既定（--sans）で表示する。

export interface FontChoice {
  /** CSS の font-family に書く名前。保存する値もこれ */
  family: string;
  /** 一覧に出す名前 */
  label: string;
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

/** 保存されている値を一覧の名前に直す。一覧にない値や空は既定（null）として扱う */
export function normalizeEditorFont(family: string | null | undefined): string | null {
  return EDITOR_FONTS.find((f) => f.family === family)?.family ?? null;
}

/** --editor-font に入れる値。選んだフォントのあとに既定の並びを付け、入っていなければそちらで表示する */
export function editorFontStack(family: string | null): string {
  const f = normalizeEditorFont(family);
  return f ? `"${f}", var(--sans)` : "var(--sans)";
}

export function applyEditorFont(family: string | null, root: HTMLElement = document.documentElement) {
  root.style.setProperty("--editor-font", editorFontStack(family));
}
