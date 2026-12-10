// 断片の形と、拡張（Node）・画面（Webview）・モックで共通に使う純粋な処理。
// DOM にも Node にも依存しない。

export type Status = "active" | "archived";

export interface Fragment {
  /** ファイル名（拡張子なし）。例 20261210-153012 */
  id: string;
  /** 本文（先頭の欄 front matter を除いたもの） */
  body: string;
  status: Status;
  /** タグ（付けた順） */
  tags: string[];
  createdAt: number;
  updatedAt: number;
  /** 本文の 1 行目から作ったタイトル（コミットメッセージと同じ扱い） */
  displayTitle: string;
  /** 添付した画像（添付した順。中身は attachmentData で読む） */
  attachments: Attachment[];
}

/** 断片に添付した画像（docs/image-attachments.md） */
export interface Attachment {
  /** 「断片の ID/ファイル名」 */
  id: string;
  fragmentId: string;
  position: number;
  mime: string;
  /** 大きさ（バイト） */
  size: number;
  createdAt: number;
}

/** 1 枚の大きさの上限 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 1 つの断片に添付できる枚数 */
export const MAX_ATTACHMENTS = 20;
/** タイトルの最大の文字数（超えたら … を付ける） */
const MAX_TITLE = 40;

/** 本文の 1 行目（空行は飛ばす）からタイトルを作る。見出しや箇条書きの記号は落とす */
export function titleOf(body: string): string {
  const first = body.split("\n").find((l) => l.trim()) ?? "";
  const line = first.trim().replace(/^[#\-* ]+/, "").split(/\s+/).filter(Boolean).join(" ");
  if (!line) return "無題";
  const chars = [...line];
  return chars.length > MAX_TITLE ? chars.slice(0, MAX_TITLE).join("") + "…" : line;
}

/** コピーする文字列。先頭の空行と末尾の空白を落とす */
export function textToCopy(body: string): string {
  const lines = body.split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines.join("\n").trimEnd();
}

/** 中身の先頭のバイトから画像の形式を判定する。対応していない形式なら null */
export function sniffImage(head: Uint8Array): string | null {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => head[at + i] === b);
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(ascii("GIF87a")) || starts(ascii("GIF89a"))) return "image/gif";
  if (head.length >= 12 && starts(ascii("RIFF")) && starts(ascii("WEBP"), 8)) return "image/webp";
  return null;
}

export const EXT_OF_MIME: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
export const MIME_OF_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** タグを整える：前後の空白と先頭の # を落とし、空と重複を除く */
export function normalizeTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const s = t.replace(/^#+/, "").replace(/\s+/g, " ").trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

// ---- ファイルの先頭の欄（front matter） -----------------------------------------
//
// ---
// tags: ["あとで", "調査"]
// archived: true
// ---
// 本文
//
// 知らない行はそのまま残す。タグもアーカイブもなければ欄ごと書かない。

export interface MemoFile {
  tags: string[];
  archived: boolean;
  /** tags・archived 以外の行（そのまま書き戻す） */
  extra: string[];
  body: string;
}

const FENCE = "---";

export function parseMemo(text: string): MemoFile {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const empty: MemoFile = { tags: [], archived: false, extra: [], body: src };
  if (!src.startsWith(FENCE + "\n")) return empty;
  const end = src.indexOf("\n" + FENCE, FENCE.length);
  if (end < 0) return empty;
  const after = end + 1 + FENCE.length;
  // 閉じの --- の後ろは改行か終わりでなければ欄とみなさない
  if (after < src.length && src[after] !== "\n") return empty;
  const lines = src.slice(FENCE.length + 1, end).split("\n");
  const memo: MemoFile = { tags: [], archived: false, extra: [], body: src.slice(after + 1) };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (m?.[1] === "tags") {
      const v = m[2].trim();
      if (v) memo.tags = parseList(v);
      else {
        // ブロックの形（- あとで）
        const items: string[] = [];
        while (i + 1 < lines.length && /^\s*-\s/.test(lines[i + 1])) items.push(unquote(lines[++i].replace(/^\s*-\s+/, "")));
        memo.tags = items;
      }
    } else if (m?.[1] === "archived") {
      memo.archived = /^(true|yes|on)$/i.test(m[2].trim());
    } else if (line.trim()) {
      memo.extra.push(line);
    }
  }
  memo.tags = normalizeTags(memo.tags);
  return memo;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

function parseList(v: string): string[] {
  if (v.startsWith("[")) {
    try {
      const a = JSON.parse(v);
      if (Array.isArray(a)) return a.map(String);
    } catch {}
    return v.replace(/^\[|\]$/g, "").split(",").map(unquote);
  }
  return v.split(",").map(unquote);
}

export function serializeMemo(m: MemoFile): string {
  const head: string[] = [];
  if (m.tags.length) head.push(`tags: ${JSON.stringify(m.tags).replace(/","/g, '", "')}`);
  if (m.archived) head.push("archived: true");
  head.push(...m.extra);
  // 本文が --- で始まるときは、欄と取り違えないよう空の欄を付ける
  if (!head.length && !m.body.startsWith(FENCE)) return m.body;
  return `${FENCE}\n${head.map((l) => l + "\n").join("")}${FENCE}\n${m.body}`;
}
