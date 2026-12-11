// 過去の入力（断片の本文。アーカイブしたものも含む）からの補完（docs/history-completion.md）。
//
// - 予測（Tab）：スマホの予測入力のように、文節を単位にした候補を複数出す。直前の文節（最大 3 つ）が同じところに
//   続いていたものを上にする。ブランチ名・ファイル・識別子などは、文字列が違っても種類が同じなら前の語として一致させる。
//   打ちかけの文節があればその続きを、文節の区切りの直後なら次の文節を出す。
// - 一覧（Ctrl+Space）：今打っている語を含む単語・言い回し・URL を部分一致で出す。日本語は空白で区切らないので、
//   打った語の末尾の 1 文節、2 文節…と検索語を変えて探し、長い検索語で一致したものを上にする。
// - スキル名（`/` で打つもの）：行頭・空白・日本語の直後で `/` を打つと、過去に打ったスキル名（`/code-review` など）を出し、
//   続けて打った文字を部分一致で絞り込む。
//
// 英字の大文字・小文字は区別せずに探す（同じ大小で一致したものを上にする）。

import { type AtomClass, PUNCT, URL_RE, endsWithSep, phrases, trimUrl, visibleLength } from "./phrase";

export type SuggestKind = "word" | "phrase" | "url";

export interface SourceMeta {
  /** 新しさ（ミリ秒） */
  time: number;
}

/** 予測の候補 */
export interface Ghost {
  /** カーソルの後ろに入れる文字列 */
  text: string;
  /** 今打っている語の先頭（lineBefore の中の位置。prefix を足す位置） */
  wordFrom: number;
  /** 語の先頭に足す文字列（`github.com/…` と打ったときの `https://`） */
  prefix: string;
  /** 空白・句読点の直後で、次の文節を予測したもの */
  afterBreak?: boolean;
}

export interface SuggestItem {
  kind: SuggestKind;
  text: string;
  /** 一致した検索語（打った語の末尾の何文節か。確定するとここを置き換える） */
  query: string;
  /** text の中で query と一致した位置（検索語が空なら -1） */
  match: number;
  /** 出てくる断片の数 */
  count: number;
  time: number;
}

/** これより長い行は使わない */
export const MAX_LINE = 500;
/** 予測の候補の数 */
export const PREDICT_LIMIT = 5;
/** 前の文節として見る数 */
const MAX_CONTEXT = 3;
/** 種類だけで一致した前の語・打ちかけの語の重み（文字列が同じなら 1） */
const CLASS_WEIGHT = 0.6;

/** 英字だけを小文字にする（長さが変わらないので位置をそのまま使える） */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** 打ちかけの語が、前の文節なしで予測を出せる長さか（日本語を含むなら 2 文字、英数字だけなら 3 文字から） */
export function longEnough(word: string): boolean {
  const n = visibleLength(word);
  return /[^\x00-\x7f]/.test(word) ? n >= 2 : n >= 3;
}

// ---- 取り出し -----------------------------------------------------------------

export function extractUrls(text: string): string[] {
  return [...text.matchAll(URL_RE)].map((m) => trimUrl(m[0])).filter((u) => u.length > "https://".length);
}

/** 英数字の単語・識別子・パス（3 文字以上、英字を含むもの） */
export function extractWords(text: string): string[] {
  const plain = text.replace(URL_RE, (m) => " ".repeat(m.length));
  const out: string[] = [];
  for (const m of plain.matchAll(/@?[\w$][\w$.\-/:#~+@]*/g)) {
    const w = m[0].replace(/[.\-:#~+@/]+$/, "");
    if (w.length >= 3 && /[A-Za-z]/.test(w)) out.push(w);
  }
  return out;
}

/** スキル名の候補。前が英数字・パスの記号でない `/` から */
const SKILL_RE = /(?<![\w/.:~\\-])\/[A-Za-z][\w:.-]*/g;

/**
 * スキル名（`/code-review`、`/anthropic-skills:grilling`）。行頭・空白・括弧などの直後の `/` から始まるもの。
 * パス（`src/main.ts`、`/usr/bin`、`~/foo`）、日付（`12/25`）、`A/B`、URL は取らない。末尾の `.`・`:`・`-` は外す。
 */
export function extractSkills(text: string): string[] {
  const plain = text.replace(URL_RE, (m) => " ".repeat(m.length));
  const out: string[] = [];
  for (const m of plain.matchAll(SKILL_RE)) {
    // 後ろに / が続くならパス
    if (plain[m.index! + m[0].length] === "/") continue;
    const s = m[0].replace(/[.:-]+$/, "");
    if (s.length >= 3) out.push(s);
  }
  return out;
}

/** スキル名の候補 */
export interface SkillItem {
  /** `/` から始まるスキル名 */
  text: string;
  /** 名前（`/` の後ろ）の中で、打った文字と一致した位置（打った文字が空なら -1） */
  match: number;
  /** 出てくる断片の数 */
  count: number;
  time: number;
}

// ---- 文節の索引 -------------------------------------------------------------------

interface PInfo {
  /** 文節の始まり（行頭の空白は除く） */
  start: number;
  /** 次の文節の始まり */
  to: number;
  atomTo: number;
  atom: AtomClass | null;
  /** 前の文節として比べるときの形（小文字、末尾の句読点・空白を除く） */
  key: string;
  /** 種類で比べるときの形（種類＋後ろの付属語）。先頭が識別子などでなければ null */
  ckey: string | null;
}

interface Line {
  text: string;
  lower: string;
  /** 文節（索引を作るときに分ける） */
  ph?: PInfo[];
  /** すぐ前・すぐ後ろの行（間に空行や使わない行がなければ。lines の中の位置） */
  prev?: number;
  next?: number;
}

/** [行, 文節] */
type Occ = [number, number];

interface Analysis {
  /** 文節の最初の文字（小文字）から */
  byFirst: Map<string, Occ[]>;
  /** 先頭の語の種類から */
  byClass: Map<AtomClass, Occ[]>;
  /** 文節の形から */
  byKey: Map<string, Occ[]>;
  /** 種類＋付属語の形から */
  byCKey: Map<string, Occ[]>;
}

interface Source {
  text: string;
  meta: SourceMeta;
  lines: Line[];
  /** 一覧の候補（一覧を開いたときに作る） */
  items?: Map<string, SuggestKind>;
  /** スキル名（`/` を打ったときに作る） */
  skills?: Set<string>;
  an?: Analysis;
}

const normKey = (s: string) => asciiLower(s).replace(/[\s、。，．,.;:!?！？：；…]+$/u, "").trimStart();
const tailKey = (s: string) => asciiLower(s).replace(/\s+/g, "").replace(/[、。，．,.;:!?！？：；…]+$/u, "");

function analyzeLine(text: string): PInfo[] {
  return phrases(text).map((p) => {
    const start = p.from + (text.slice(p.from, p.to).length - text.slice(p.from, p.to).trimStart().length);
    const body = text.slice(start, p.to);
    return {
      start,
      to: p.to,
      atomTo: Math.max(p.atomTo, start),
      atom: p.atom,
      key: normKey(body),
      ckey: p.atom ? `${p.atom}\0${tailKey(text.slice(p.atomTo, p.to))}` : null,
    };
  });
}

function push<K>(m: Map<K, Occ[]>, k: K, v: Occ) {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

function analysis(src: Source): Analysis {
  if (src.an) return src.an;
  const an: Analysis = { byFirst: new Map(), byClass: new Map(), byKey: new Map(), byCKey: new Map() };
  src.lines.forEach((line, li) => {
    line.ph ??= analyzeLine(line.text);
    line.ph.forEach((p, pi) => {
      if (p.start >= p.to) return;
      push(an.byFirst, line.lower[p.start], [li, pi]);
      if (p.key) push(an.byKey, p.key, [li, pi]);
      if (p.atom) push(an.byClass, p.atom, [li, pi]);
      if (p.ckey) push(an.byCKey, p.ckey, [li, pi]);
    });
  });
  src.an = an;
  return an;
}

function makeLine(text: string): Line {
  return { text, lower: asciiLower(text) };
}

function buildSource(text: string, meta: SourceMeta): Source {
  const lines: Line[] = [];
  let prev: number | undefined;
  for (const raw of text.split("\n")) {
    const t = raw.replace(/\r$/, "");
    if (!t.trim() || t.length > MAX_LINE) {
      prev = undefined;
      continue;
    }
    const line = makeLine(t);
    if (prev !== undefined) {
      line.prev = prev;
      lines[prev].next = lines.length;
    }
    prev = lines.length;
    lines.push(line);
  }
  return { text, meta, lines };
}

/** 中身のある最初・最後の文節の番号（なければ -1） */
function firstPhrase(ph: PInfo[]): number {
  return ph.findIndex((p) => p.start < p.to);
}
function lastPhrase(ph: PInfo[]): number {
  let i = ph.length - 1;
  while (i >= 0 && ph[i].start >= ph[i].to) i--;
  return i;
}

// ---- 一覧の候補 ---------------------------------------------------------------------

function itemsOf(src: Source): Map<string, SuggestKind> {
  if (src.items) return src.items;
  const items = new Map<string, SuggestKind>();
  for (const line of src.lines) {
    const t = line.text;
    // 言い回し：日本語を含む 1〜3 文節の連なり
    line.ph ??= analyzeLine(t);
    const ph = line.ph;
    for (let i = 0; i < ph.length; i++) {
      for (let n = 1; n <= 3 && i + n <= ph.length; n++) {
        const s = t.slice(ph[i].start, ph[i + n - 1].to).trim().replace(/[、。，．,]+$/, "");
        if (!/[^\x00-\x7f]/.test(s) || items.has(s) || visibleLength(s) < 3) continue;
        items.set(s, "phrase");
      }
    }
    for (const w of extractWords(t)) if (!items.has(w)) items.set(w, "word");
    for (const u of extractUrls(t)) items.set(u, "url");
  }
  src.items = items;
  return items;
}

function skillsOf(src: Source): Set<string> {
  src.skills ??= new Set(src.lines.flatMap((l) => extractSkills(l.text)));
  return src.skills;
}

/** 一覧の並び（「すべて」で出す順） */
export const KIND_ORDER: SuggestKind[] = ["word", "phrase", "url"];

// ---- 予測 ------------------------------------------------------------------------

interface TypedPhrase {
  key: string;
  ckey: string | null;
  /** 後ろで改行している（前の行の最後の文節） */
  eol?: boolean;
}

interface Match {
  li: number;
  /** 続きの始まり（行の中の位置） */
  end: number;
  /** 一致した前の文節の数（種類だけの一致は CLASS_WEIGHT） */
  ctx: number;
  /** 打ちかけの語の一致の重み */
  q: number;
  exact: boolean;
  prefix: string;
}

interface Agg {
  text: string;
  prefix: string;
  /** 出所ごとの重み（一番大きいもの） */
  bySrc: Map<Source, number>;
  exact: boolean;
  /** 長めの候補（2 文節、行の残り）は 2 つ以上の出所に出るときだけ出す */
  long: number;
  /** 出てくる回数（同じ出所の中で何度も出るもの） */
  occ: number;
  time: number;
}

/** 長めの候補の重み */
const LONG_WEIGHT = [1, 0.5, 0.3];

export class SuggestIndex {
  private sources = new Map<string, Source>();
  private extraCache: Source | null = null;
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

  /**
   * まだ文節に分けていない出所を、deadline（performance.now() の値）まで分け、一覧の候補も取り出しておく。
   * 全部終えたら true（打鍵や一覧を開くたびに分けずに済むよう、手が空いたときに呼ぶ）。
   */
  warm(deadline: number): boolean {
    for (const s of this.sources.values()) {
      if (s.an && s.items && s.skills) continue;
      if (performance.now() > deadline) return false;
      analysis(s);
      itemsOf(s);
      skillsOf(s);
    }
    return true;
  }

  private allSources(extra?: string): Source[] {
    const out = [...this.sources.values()];
    if (extra?.trim()) {
      if (this.extraCache?.text !== extra) this.extraCache = buildSource(extra, { time: Date.now() });
      out.push(this.extraCache);
    }
    return out;
  }

  /** 取り出した語に除外したものが入っているか */
  private hasExcluded(text: string): boolean {
    if (!this.excludes.size) return false;
    return extractWords(text).some((w) => this.excludes.has(w)) || extractUrls(text).some((u) => this.excludes.has(u));
  }

  /** 1 位の候補（ゴーストテキスト） */
  ghost(lineBefore: string, extra?: string): Ghost | null {
    return this.predict(lineBefore, extra, 1)[0] ?? null;
  }

  /**
   * 予測の候補。lineBefore は今の行の先頭からカーソルまで（カーソルは行末にある前提）。
   * extra は今編集している断片の、カーソルのある行を空にした本文。
   * prevLine はすぐ前の行。行頭（何も打っていない行）では、その最後の文節の後ろで改行していたところの、
   * 次の行の最初の文節を出す。打ちかけの行でも、前の文節として前の行の終わりまで見る。
   */
  predict(lineBefore: string, extra?: string, limit = PREDICT_LIMIT, prevLine = ""): Ghost[] {
    if (lineBefore.length > MAX_LINE) return [];
    const prevPh = prevLine.trim() && prevLine.length <= MAX_LINE ? analyzeLine(prevLine).filter((p) => p.start < p.to) : [];
    const prevCtx: TypedPhrase[] = prevPh.map((p, i) => ({ key: p.key, ckey: p.ckey, eol: i === prevPh.length - 1 }));
    // 行頭：前の行の続き（次の行の最初の文節）を出す
    const lineStart = !lineBefore.trim();
    if (lineStart && !prevCtx.length) return [];
    const tp = lineStart ? [] : analyzeLine(lineBefore);
    const last = tp[tp.length - 1];
    // 参照トークンや識別子の末尾の記号（`)` など）は区切りではない
    const atBoundary = lineStart || (endsWithSep(lineBefore) && last.atomTo < lineBefore.length);
    const ctx: TypedPhrase[] = [...prevCtx, ...(atBoundary ? tp : tp.slice(0, -1))].slice(-MAX_CONTEXT);
    const partial = atBoundary ? "" : lineBefore.slice(last.start);
    const wordFrom = atBoundary ? lineBefore.length : last.start;
    // 文節の区切りの直後は、前の文節が短すぎるときは出さない（「の、」の後ろなど）
    if (atBoundary) {
      const lc = ctx[ctx.length - 1];
      if (!lc || (!lc.ckey && !longEnough(lc.key))) return [];
    }
    const sources = this.allSources(extra);
    const matches = new Map<Source, Match[]>();
    const add = (src: Source, m: Match) => {
      const a = matches.get(src);
      if (a) a.push(m);
      else matches.set(src, [m]);
    };
    const partialOk = !atBoundary && (longEnough(partial) || (last.atom !== null && last.atomTo === lineBefore.length && last.atom !== "num"));

    for (const src of sources) {
      const an = analysis(src);
      const seen = new Map<string, Match>();
      const keep = (m: Match) => {
        // 前の文節が一致しないときは、打ちかけの語が十分に長いときだけ
        if (m.ctx === 0 && (atBoundary || !partialOk)) return;
        const k = `${m.li}:${m.end}`;
        const old = seen.get(k);
        if (!old || old.q * 4 ** old.ctx < m.q * 4 ** m.ctx) seen.set(k, m);
      };
      if (atBoundary) {
        const lc = ctx[ctx.length - 1];
        const occs = [...(an.byKey.get(lc.key) ?? []), ...(lc.ckey ? (an.byCKey.get(lc.ckey) ?? []) : [])];
        for (const [li, pi] of occs) {
          const ph = src.lines[li].ph!;
          if (lineStart) {
            // 行の最後の文節で、すぐ後ろに行が続くところ
            const ni = src.lines[li].next;
            if (ni === undefined || pi !== lastPhrase(ph)) continue;
            const nph = src.lines[ni].ph!;
            const fi = firstPhrase(nph);
            if (fi < 0) continue;
            keep({ li: ni, end: nph[fi].start, ctx: contextScore(ctx, src, ni, fi), q: 1, exact: true, prefix: "" });
            continue;
          }
          if (pi + 1 >= ph.length) continue;
          keep({ li, end: ph[pi + 1].start, ctx: contextScore(ctx, src, li, pi + 1), q: 1, exact: true, prefix: "" });
        }
      } else {
        const pl = asciiLower(partial);
        // 文字列で一致
        for (const [li, pi] of an.byFirst.get(pl[0]) ?? []) {
          const line = src.lines[li];
          const p = line.ph![pi];
          if (!line.lower.startsWith(pl, p.start)) continue;
          const end = p.start + partial.length;
          keep({ li, end, ctx: contextScore(ctx, src, li, pi), q: 1, exact: line.text.startsWith(partial, p.start), prefix: "" });
        }
        // 種類で一致（打ち終えた識別子・ブランチ名などの後ろ）
        const atomDone = last.atom && last.atomTo < lineBefore.length;
        if (last.atom && atomDone) {
          const tail = asciiLower(lineBefore.slice(last.atomTo).trimStart());
          for (const [li, pi] of an.byClass.get(last.atom) ?? []) {
            const line = src.lines[li];
            const p = line.ph![pi];
            const s0 = tail ? p.atomTo + (line.text.slice(p.atomTo).length - line.text.slice(p.atomTo).trimStart().length) : p.atomTo;
            if (!line.lower.startsWith(tail, s0)) continue;
            keep({ li, end: s0 + tail.length, ctx: contextScore(ctx, src, li, pi), q: CLASS_WEIGHT, exact: false, prefix: "" });
          }
        }
        // `github.com/…` のように https:// や www. を省いて打った URL
        if (!seen.size && /^[a-z0-9][\w.-]*[./]/i.test(partial) && !/^(https?:|www\.)/i.test(partial) && !/\s/.test(partial)) {
          for (const prefix of ["https://", "https://www.", "http://", "http://www.", "www."]) {
            const needle = prefix + pl;
            for (const [li, pi] of an.byFirst.get(needle[0]) ?? []) {
              const line = src.lines[li];
              const p = line.ph![pi];
              if (!line.lower.startsWith(needle, p.start)) continue;
              keep({ li, end: p.start + needle.length, ctx: contextScore(ctx, src, li, pi), q: 1, exact: true, prefix });
            }
            if (seen.size) break;
          }
        }
      }
      for (const m of seen.values()) add(src, m);
    }

    // 候補にまとめる
    const agg = new Map<string, Agg>();
    for (const [src, ms] of matches) {
      for (const m of ms) {
        const line = src.lines[m.li];
        if (this.excludes.has(line.text.trim())) continue;
        const w = m.q * 4 ** m.ctx;
        candidates(line, m.end).forEach((text, long) => {
          if (!text || this.hasExcluded(partial + text)) return;
          const key = m.prefix + "\0" + text;
          let a = agg.get(key);
          if (!a) agg.set(key, (a = { text, prefix: m.prefix, bySrc: new Map(), exact: false, long, occ: 0, time: 0 }));
          a.bySrc.set(src, Math.max(a.bySrc.get(src) ?? 0, w));
          a.occ++;
          a.exact ||= m.exact;
          a.time = Math.max(a.time, src.meta.time);
        });
      }
    }
    const ranked = [...agg.values()]
      .filter((a) => a.long === 0 || a.bySrc.size >= 2)
      .map((a) => ({ a, score: [...a.bySrc.values()].reduce((x, y) => x + y, 0) * LONG_WEIGHT[a.long] }))
      .sort(
        (x, y) =>
          y.score - x.score || +y.a.exact - +x.a.exact || y.a.bySrc.size - x.a.bySrc.size || y.a.occ - x.a.occ || y.a.time - x.a.time,
      );
    return ranked.slice(0, limit).map(({ a }) => ({ text: a.text, wordFrom, prefix: a.prefix, afterBreak: atBoundary }));
  }

  /**
   * 一覧。typed（打っている語）を含む単語・言い回し・URL を出す（kind が null なら種類ごとに少しずつ、KIND_ORDER の順）。
   * typed の末尾の文節の連なり（listQueries）を検索語にし、長い検索語で一致したものを上にする。
   * typed が空なら新しい順。
   */
  list(typed: string, kind: SuggestKind | null, extra?: string, limit = 30): SuggestItem[] {
    const queries = listQueries(typed);
    const lowers = queries.map(asciiLower);
    const agg = new Map<string, SuggestItem>();
    for (const src of this.allSources(extra)) {
      for (const [text, k] of itemsOf(src)) {
        if (kind && k !== kind) continue;
        const key = k + "\0" + text;
        const it = agg.get(key);
        if (it) {
          it.count++;
          it.time = Math.max(it.time, src.meta.time);
          continue;
        }
        // 打ったものと同じ（確定しても変わらない）ものは出さない
        if (queries.includes(text)) continue;
        let qi = 0;
        let match = -1;
        if (typed) {
          const lt = asciiLower(text);
          for (; qi < lowers.length; qi++) if ((match = lt.indexOf(lowers[qi])) >= 0) break;
          if (match < 0) continue;
        }
        agg.set(key, { kind: k, text, query: queries[qi], match, count: 1, time: src.meta.time });
      }
    }
    const items = [...agg.values()].filter((it) => !this.isExcludedItem(it));
    items.sort((a, b) => {
      if (typed) {
        if (a.query.length !== b.query.length) return b.query.length - a.query.length;
        const pa = +(a.match === 0);
        const pb = +(b.match === 0);
        if (pa !== pb) return pb - pa;
        return b.count - a.count || b.time - a.time || a.text.length - b.text.length;
      }
      return b.time - a.time || b.count - a.count;
    });
    if (kind) return items.slice(0, limit);
    const per = Math.max(3, Math.floor(limit / KIND_ORDER.length));
    return KIND_ORDER.flatMap((k) => items.filter((it) => it.kind === k).slice(0, per));
  }

  /**
   * スキル名の一覧。query は `/` の後ろに打った文字。名前に query を含むものを、部分一致で出す。
   * 先頭で一致したもの、`-`・`:` の後ろ（語の頭）で一致したもの、途中で一致したものの順。同じなら出てくる断片の多い順、新しい順。
   * 打ったものと同じスキル名（確定しても変わらない）は出さない。
   */
  skills(query: string, extra?: string, limit = 30): SkillItem[] {
    const q = asciiLower(query);
    const agg = new Map<string, SkillItem>();
    for (const src of this.allSources(extra)) {
      for (const text of skillsOf(src)) {
        const it = agg.get(text);
        if (it) {
          it.count++;
          it.time = Math.max(it.time, src.meta.time);
          continue;
        }
        const name = asciiLower(text.slice(1));
        const match = q ? name.indexOf(q) : -1;
        if (q && match < 0) continue;
        if (name === q || this.excludes.has(text)) continue;
        agg.set(text, { text, match, count: 1, time: src.meta.time });
      }
    }
    const rank = (it: SkillItem) => (it.match <= 0 ? 0 : /[-:_.]/.test(it.text[it.match]) ? 1 : 2);
    return [...agg.values()]
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          +b.text.slice(1).startsWith(query) - +a.text.slice(1).startsWith(query) ||
          b.count - a.count ||
          b.time - a.time ||
          a.text.length - b.text.length,
      )
      .slice(0, limit);
  }

  private isExcludedItem(it: SuggestItem): boolean {
    if (this.excludes.has(it.text)) return true;
    return it.kind === "phrase" && this.hasExcluded(it.text);
  }
}

/**
 * 前の文節が、行 li の文節 pi の前にいくつ同じ順で並んでいるか（種類だけの一致は CLASS_WEIGHT）。
 * すぐ前の行にもさかのぼる。改行の位置も同じでなければ一致としない。
 */
function contextScore(ctx: TypedPhrase[], src: Source, li: number, pi: number): number {
  let score = 0;
  for (let k = 1; k <= ctx.length; k++) {
    // 一つ前の文節（行頭の空白だけの文節は飛ばす）
    let eol = false;
    do pi--;
    while (pi >= 0 && src.lines[li].ph![pi].start >= src.lines[li].ph![pi].to);
    if (pi < 0) {
      const prev = src.lines[li].prev;
      if (prev === undefined) break;
      li = prev;
      pi = lastPhrase(src.lines[li].ph!);
      eol = true;
      if (pi < 0) break;
    }
    const t = ctx[ctx.length - k];
    const s = src.lines[li].ph![pi];
    if (!!t.eol !== eol) break;
    if (t.key === s.key) score += 1;
    else if (t.ckey && t.ckey === s.ckey) score += CLASS_WEIGHT;
    else break;
  }
  return score;
}

/**
 * 続きの候補：[文節（英数字の語の途中なら語）の終わりまで, もう 1 つ, 行の残り]。
 * 句読点・空白を除いて 1 文字しかない続き（「を」など）は次の文節までのばす。
 */
function candidates(line: Line, end: number): string[] {
  const ph = line.ph!;
  const text = line.text;
  // 英数字の語・URL の途中なら、まず語の終わりまで
  const inAtom = ph.find((p) => p.start < end && end < p.atomTo);
  const ends = [...(inAtom ? [inAtom.atomTo] : []), ...ph.map((p) => p.to)].filter((t) => t > end);
  if (!ends.length) return [];
  let i = 0;
  while (i < ends.length - 1 && visibleLength(text.slice(end, ends[i])) < 2) i++;
  const atEnd = (to: number) => to >= text.length;
  const cut = (to: number) => (atEnd(to) ? text.slice(end, to).trimEnd() : text.slice(end, to));
  const out = [cut(ends[i])];
  if (i + 1 < ends.length) out.push(cut(ends[i + 1]));
  if (i + 2 < ends.length) out.push(cut(text.length));
  return out.map((s) => (s.trim() ? s : ""));
}

/**
 * Ctrl+→ で確定する長さ。打ちかけの文節の続きなら文節の終わりまで、文節の切れ目からなら次の 1 文節。
 * URL と参照トークンは丸ごと。後ろの空白は確定しない（「fix│ the bug」→「fix the│ bug」）。
 */
export function nextWordLength(word: string, rest: string): number {
  const text = word + rest;
  const at = word.length;
  const ends = phrases(text)
    .map((p) => p.to)
    .filter((t) => t > at);
  let to = ends.find((t) => text.slice(at, t).trim()) ?? text.length;
  const chunk = text.slice(at, to);
  if (to < text.length) to -= chunk.length - chunk.trimEnd().length;
  return to - at;
}

/** 一覧の候補を確定したときに、検索語と置き換える文字列 */
export function insertText(it: SuggestItem): string {
  if (it.kind !== "phrase" || it.match <= 0) return it.text;
  return it.text.slice(it.match);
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

/**
 * 一覧の検索語。打っている語（listQueryFrom から）の、末尾の 1 文節、2 文節…の連なりを長い順に。
 * 「今日はテストを実」→ ["今日はテストを実", "テストを実", "実"]
 */
export function listQueries(typed: string): string[] {
  if (!typed) return [""];
  const out: string[] = [];
  for (const p of phrases(typed)) {
    const q = typed.slice(p.from);
    if (q && !out.includes(q)) out.push(q);
  }
  return out.length ? out : [typed];
}

/** 検索語として続けられる文字か（空白・句読点で一覧を閉じる） */
export function isQueryChar(ch: string): boolean {
  return !/\s/.test(ch) && !PUNCT.has(ch);
}
