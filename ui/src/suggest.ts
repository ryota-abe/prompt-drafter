// 過去の入力（断片の本文、クリップボード履歴）からの補完（docs/history-completion.md）。
//
// - ゴーストテキスト：カーソルの前の文字列と前方一致した箇所から、その行の終わりまでを 1 件出す。
//   今の行の先頭から一致するものを最優先し、なければ語の区切りごとに短くして探す（一番長く一致したものを採る）。
// - 一覧：今打っている語を含む URL・単語・行を部分一致で出す。
//
// 英字の大文字・小文字は区別せずに探す（同じ大小で一致したものを上にする）。

import { TOKEN_RE } from "./tokens";

export type SuggestKind = "url" | "word" | "line";

export interface SourceMeta {
  /** 新しさ（ミリ秒） */
  time: number;
  pinned: boolean;
}

/** ゴーストテキスト */
export interface Ghost {
  /** 続き（カーソルの後ろに薄く出す文字列） */
  text: string;
  /** 今打っている語の先頭（lineBefore の中の位置） */
  wordFrom: number;
  /** 語の先頭に足す文字列（`github.com/…` と打ったときの `https://`） */
  prefix: string;
}

export interface SuggestItem {
  kind: SuggestKind;
  text: string;
  /** text の中で検索語と一致した位置（検索語が空なら -1） */
  match: number;
  /** 出てくる断片・クリップボードの項目の数 */
  count: number;
  time: number;
  pinned: boolean;
}

/** これより長い行は使わない */
export const MAX_LINE = 500;
/** これより長いクリップボードの項目は使わない */
export const MAX_CLIP = 10_000;

/** 英字だけを小文字にする（長さが変わらないので位置をそのまま使える） */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

// ---- 語の区切り -----------------------------------------------------------

type Cls = "space" | "punct" | "ascii" | "hira" | "kata" | "kanji" | "other" | "url" | "token";

const PUNCT = new Set([..."、。，．・「」『』（）()[]{}<>\"'`,;!?！？：；…【】〈〉《》〔〕“”‘’"]);

function charClass(ch: string): Cls {
  if (/\s/.test(ch)) return "space";
  if (PUNCT.has(ch)) return "punct";
  const c = ch.codePointAt(0)!;
  if (c < 0x80) return "ascii";
  if (/\p{Script=Hiragana}/u.test(ch)) return "hira";
  if (/\p{Script=Katakana}/u.test(ch)) return "kata";
  if (/\p{Script=Han}/u.test(ch) || ch === "々") return "kanji";
  return "other";
}

/** URL（全角文字や括弧、句読点の直前まで） */
const URL_RE = /https?:\/\/[^\s<>"'`、。「」『』（）【】　-鿿＀-￯]+/g;

function trimUrl(u: string): string {
  let s = u.replace(/[.,;:!?]+$/, "");
  if (s.endsWith(")") && !s.includes("(")) s = s.replace(/\)+$/, "").replace(/[.,;:!?]+$/, "");
  return s;
}

export interface Segment {
  from: number;
  to: number;
  cls: Cls;
}

/** URL と参照トークンは丸ごと 1 つ。それ以外は文字の種類が変わるところで区切る（句読点は 1 文字ずつ） */
export function segments(text: string): Segment[] {
  const atomic: Segment[] = [];
  for (const m of text.matchAll(new RegExp(TOKEN_RE.source, "g"))) atomic.push({ from: m.index!, to: m.index! + m[0].length, cls: "token" });
  for (const m of text.matchAll(URL_RE)) {
    const from = m.index!;
    const to = from + trimUrl(m[0]).length;
    if (!atomic.some((a) => from < a.to && a.from < to)) atomic.push({ from, to, cls: "url" });
  }
  atomic.sort((a, b) => a.from - b.from);
  const out: Segment[] = [];
  let i = 0;
  let k = 0;
  while (i < text.length) {
    if (k < atomic.length && atomic[k].from === i) {
      out.push(atomic[k]);
      i = atomic[k++].to;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    let cls = charClass(ch);
    // 長音符は前の文字の種類を引き継ぐ
    const last = out[out.length - 1];
    if (ch === "ー" && last && last.to === i && (last.cls === "kata" || last.cls === "hira")) cls = last.cls;
    if (last && last.to === i && last.cls === cls && cls !== "punct" && cls !== "url" && cls !== "token") last.to = i + ch.length;
    else out.push({ from: i, to: i + ch.length, cls });
    i += ch.length;
  }
  return out;
}

const isWordCls = (c: Cls) => c !== "space" && c !== "punct";

/** text の pos が語の始まりか（行頭、または前の文字と種類が違う） */
function isWordStart(text: string, pos: number): boolean {
  if (pos === 0) return true;
  const prev = charClass(String.fromCodePoint(text.codePointAt(pos - 1) ?? 0));
  const cur = text.slice(pos, pos + 2);
  const ch = String.fromCodePoint(cur.codePointAt(0)!);
  if (ch === "ー") return false;
  const c = charClass(ch);
  return prev === "space" || prev === "punct" || c === "punct" || prev !== c;
}

/** 低サロゲートの直前なら 1 つ戻す */
function isInsideSurrogate(text: string, pos: number): boolean {
  const c = text.charCodeAt(pos);
  return c >= 0xdc00 && c <= 0xdfff;
}

/** 今打っている語がゴーストテキストを出せる長さか（日本語を含むなら 2 文字、英数字だけなら 3 文字から） */
export function longEnough(word: string, cls: Cls): boolean {
  if (cls === "token" || cls === "url") return true;
  const n = [...word].length;
  return /[^\x00-\x7f]/.test(word) ? n >= 2 : n >= 3;
}

/**
 * Ctrl+→ で確定する長さ。打ちかけの語（word）の続きなら語の終わりまで、
 * 語の切れ目からなら空白を含めて次の 1 語まで。URL と参照トークンは丸ごと。
 */
export function nextWordLength(word: string, rest: string): number {
  const segs = segments(word + rest);
  const at = word.length;
  let i = segs.findIndex((s) => s.to > at);
  if (i < 0) return rest.length;
  if (segs[i].cls === "space" && i + 1 < segs.length) i++;
  return segs[i].to - at;
}

// ---- 取り出し -----------------------------------------------------------------

function stripTokens(text: string): string {
  return text.replace(new RegExp(TOKEN_RE.source, "g"), (m) => " ".repeat(m.length));
}

export function extractUrls(text: string): string[] {
  return [...stripTokens(text).matchAll(URL_RE)].map((m) => trimUrl(m[0])).filter((u) => u.length > "https://".length);
}

/** 英数字の単語・識別子・パス（3 文字以上、英字を含むもの） */
export function extractWords(text: string): string[] {
  const plain = stripTokens(text).replace(URL_RE, (m) => " ".repeat(m.length));
  const out: string[] = [];
  for (const m of plain.matchAll(/@?[\w$][\w$.\-/:#~+@]*/g)) {
    const w = m[0].replace(/[.\-:#~+@/]+$/, "");
    if (w.length >= 3 && /[A-Za-z]/.test(w)) out.push(w);
  }
  return out;
}

interface Line {
  text: string;
  lower: string;
  /** 参照トークンの範囲（ない行は空） */
  tokens: [number, number][];
}

interface Source {
  text: string;
  meta: SourceMeta;
  lines: Line[];
  /** 一覧の候補（一覧を開いたときに作る） */
  items?: Map<string, SuggestKind>;
}

function makeLine(text: string): Line {
  const tokens: [number, number][] = [];
  if (text.includes("@[")) for (const m of text.matchAll(new RegExp(TOKEN_RE.source, "g"))) tokens.push([m.index!, m.index! + m[0].length]);
  return { text, lower: asciiLower(text), tokens };
}

function buildSource(text: string, meta: SourceMeta): Source {
  const lines: Line[] = [];
  for (const raw of text.split("\n")) {
    const t = raw.replace(/\r$/, "");
    if (t.trim() && t.length <= MAX_LINE) lines.push(makeLine(t));
  }
  return { text, meta, lines };
}

function itemsOf(src: Source): Map<string, SuggestKind> {
  if (src.items) return src.items;
  const items = new Map<string, SuggestKind>();
  for (const { text: t } of src.lines) {
    const trimmed = t.trim();
    if ([...trimmed].length >= 2) items.set(trimmed, "line");
    for (const w of extractWords(t)) if (!items.has(w)) items.set(w, "word");
    for (const u of extractUrls(t)) items.set(u, "url");
  }
  src.items = items;
  return items;
}

const KIND_ORDER: SuggestKind[] = ["url", "word", "line"];

interface Hit {
  rest: string;
  prefix: string;
  anchor: number;
  exact: boolean;
  src: Source;
}

export class SuggestIndex {
  private sources = new Map<string, Source>();
  /** 除外した文字列（URL・単語・行） */
  excludes = new Set<string>();

  /** 出所を足す・差し替える。本文が同じなら作り直さない */
  setSource(key: string, text: string, meta: SourceMeta) {
    const s = this.sources.get(key);
    if (s && s.text === text) {
      s.meta = meta;
      return;
    }
    this.sources.set(key, buildSource(text, meta));
  }

  /** keys にないものを消す */
  retain(keys: Set<string>) {
    for (const k of [...this.sources.keys()]) if (!keys.has(k)) this.sources.delete(k);
  }

  get size() {
    return this.sources.size;
  }

  private allSources(extra?: string): Source[] {
    const out = [...this.sources.values()];
    if (extra?.trim()) out.push(buildSource(extra, { time: Date.now(), pinned: false }));
    return out;
  }

  /** 取り出した語に除外したものが入っているか */
  private hasExcluded(text: string): boolean {
    if (!this.excludes.size) return false;
    return extractWords(text).some((w) => this.excludes.has(w)) || extractUrls(text).some((u) => this.excludes.has(u));
  }

  /**
   * ゴーストテキスト。lineBefore は今の行の先頭からカーソルまで（カーソルは行末にある前提）。
   * extra は今編集している断片の、カーソルのある行を除いた本文。
   */
  ghost(lineBefore: string, extra?: string): Ghost | null {
    if (!lineBefore.trim() || lineBefore.length > MAX_LINE) return null;
    const segs = segments(lineBefore);
    const last = segs[segs.length - 1];
    if (!last || last.to !== lineBefore.length || !isWordCls(last.cls)) return null;
    // 探す元になる文字列：語の始まりから行末までのうち、出せる長さになる最も短いもの
    // （「確認し」の「し」のように、送り仮名だけでは短すぎるため）
    let base = -1;
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].cls === "space") continue;
      if (longEnough(lineBefore.slice(segs[i].from), segs[i].cls)) {
        base = segs[i].from;
        break;
      }
    }
    if (base < 0) return null;
    const word = lineBefore.slice(base);
    // それより長く一致させる位置の候補（長いものから）。語の始まりごと
    const anchors = segs.filter((s) => s.cls !== "space" && s.from < base).map((s) => lineBefore.slice(s.from, base));
    const wordLower = asciiLower(word);
    const hits: Hit[] = [];
    const sources = this.allSources(extra);

    const scan = (needle: string, prefix: string, withAnchors: boolean) => {
      const nl = asciiLower(needle);
      for (const src of sources) {
        for (const line of src.lines) {
          if (this.excludes.has(line.text.trim())) continue;
          for (let p = line.lower.indexOf(nl); p >= 0; p = line.lower.indexOf(nl, p + 1)) {
            if (isInsideSurrogate(line.text, p) || !isWordStart(line.text, p)) continue;
            if (line.tokens.some(([a, b]) => a < p && p < b)) continue;
            const end = p + needle.length;
            // 参照トークンの途中で終わる一致は使わない
            if (line.tokens.some(([a, b]) => a < end && end < b)) continue;
            const rest = line.text.slice(end).trimEnd();
            if (!rest) continue;
            let anchor = needle.length;
            let exact = line.text.slice(p, end) === needle;
            if (withAnchors) {
              for (const a of anchors) {
                const q = p - a.length;
                if (q < 0 || !isWordStart(line.text, q) || line.lower.slice(q, p) !== asciiLower(a)) continue;
                anchor += a.length;
                exact = exact && line.text.slice(q, p) === a;
                break;
              }
            }
            hits.push({ rest, prefix, anchor, exact, src });
          }
        }
      }
    };
    scan(word, "", true);
    // `github.com/…` のように https:// や www. を省いて打った URL
    if (!hits.length && base === last.from && last.cls === "ascii" && /^[a-z0-9]/i.test(word) && /[./]/.test(word) && !/^(https?:|www\.)/i.test(wordLower)) {
      for (const prefix of ["https://", "https://www.", "http://", "http://www.", "www."]) {
        scan(prefix + word, prefix, false);
        if (hits.length) break;
      }
      for (const h of hits) h.anchor = word.length;
    }
    if (!hits.length) return null;

    const best = Math.max(...hits.map((h) => h.anchor));
    const groups = new Map<string, { hit: Hit; srcs: Set<Source>; exact: boolean; pinned: boolean; time: number }>();
    for (const h of hits) {
      if (h.anchor !== best) continue;
      if (this.hasExcluded(word + h.rest)) continue;
      const key = h.prefix + "\0" + h.rest;
      const g = groups.get(key) ?? { hit: h, srcs: new Set(), exact: false, pinned: false, time: 0 };
      g.srcs.add(h.src);
      g.exact ||= h.exact;
      g.pinned ||= h.src.meta.pinned;
      g.time = Math.max(g.time, h.src.meta.time);
      groups.set(key, g);
    }
    const ranked = [...groups.values()].sort(
      (a, b) => +b.exact - +a.exact || +b.pinned - +a.pinned || b.srcs.size - a.srcs.size || b.time - a.time,
    );
    const top = ranked[0];
    if (!top) return null;
    return { text: top.hit.rest, wordFrom: base, prefix: top.hit.prefix };
  }

  /**
   * 一覧。query を含む URL・単語・行を出す（kind が null なら種類ごとに少しずつ）。
   * query が空なら新しい順。
   */
  list(query: string, kind: SuggestKind | null, extra?: string, limit = 30): SuggestItem[] {
    const q = asciiLower(query);
    const agg = new Map<string, SuggestItem>();
    for (const src of this.allSources(extra)) {
      for (const [text, k] of itemsOf(src)) {
        if (kind && k !== kind) continue;
        if (text === query) continue;
        const match = q ? asciiLower(text).indexOf(q) : -1;
        if (q && match < 0) continue;
        const key = k + "\0" + text;
        const it = agg.get(key);
        if (it) {
          it.count++;
          it.time = Math.max(it.time, src.meta.time);
          it.pinned ||= src.meta.pinned;
        } else agg.set(key, { kind: k, text, match, count: 1, time: src.meta.time, pinned: src.meta.pinned });
      }
    }
    const items = [...agg.values()].filter((it) => !this.isExcludedItem(it));
    items.sort((a, b) => {
      if (q) {
        const pa = +(a.match === 0);
        const pb = +(b.match === 0);
        if (pa !== pb) return pb - pa;
        return +b.pinned - +a.pinned || b.count - a.count || b.time - a.time || a.text.length - b.text.length;
      }
      return b.time - a.time || +b.pinned - +a.pinned || b.count - a.count;
    });
    if (kind) return items.slice(0, limit);
    const per = Math.max(3, Math.floor(limit / KIND_ORDER.length));
    return KIND_ORDER.flatMap((k) => items.filter((it) => it.kind === k).slice(0, per));
  }

  private isExcludedItem(it: SuggestItem): boolean {
    if (this.excludes.has(it.text)) return true;
    return it.kind === "line" && this.hasExcluded(it.text);
  }
}

/** 一覧の候補を確定したときに、検索語と置き換える文字列 */
export function insertText(it: SuggestItem): string {
  if (it.kind !== "line" || it.match <= 0) return it.text;
  // 参照トークンの途中からは入れない
  let from = it.match;
  for (const m of it.text.matchAll(new RegExp(TOKEN_RE.source, "g"))) {
    if (m.index! < from && from < m.index! + m[0].length) from = m.index!;
  }
  return it.text.slice(from);
}

/** 一覧を開いたときの検索語の先頭（直前の空白・句読点の後ろ） */
export function listQueryFrom(lineBefore: string): number {
  let i = lineBefore.length;
  while (i > 0) {
    const ch = lineBefore[i - 1];
    if (/\s/.test(ch) || PUNCT.has(ch)) break;
    i--;
  }
  return i;
}

/** 検索語として続けられる文字か（空白・句読点で一覧を閉じる） */
export function isQueryChar(ch: string): boolean {
  return !/\s/.test(ch) && !PUNCT.has(ch);
}
