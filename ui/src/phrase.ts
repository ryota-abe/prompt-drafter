// 文節（フレーズ）の区切り（docs/phrase-completion.md）。
//
// Intl.Segmenter（ICU の辞書）で単語に分け、付属語（助詞・助動詞・補助動詞）を前の語に付けて文節にする。
// 英数字・記号の並び（識別子、パス、ブランチ名）、URL、参照トークンは丸ごと 1 語として扱う。
// 文節は文字列を隙間なく分ける（句読点・空白は前の文節に付く）。
// Intl.Segmenter がない環境では、文字の種類の変わり目で区切る。

import { TOKEN_RE } from "./tokens";

// ---- 文字の種類 -----------------------------------------------------------------

export type CharCls = "space" | "punct" | "ascii" | "hira" | "kata" | "kanji" | "other";

export const PUNCT = new Set([..."、。，．・「」『』（）()[]{}<>\"'`,;!?！？：；…【】〈〉《》〔〕“”‘’"]);

export function charClass(ch: string): CharCls {
  if (/\s/.test(ch)) return "space";
  if (PUNCT.has(ch)) return "punct";
  const c = ch.codePointAt(0)!;
  if (c < 0x80) return "ascii";
  if (/\p{Script=Hiragana}/u.test(ch)) return "hira";
  if (/\p{Script=Katakana}/u.test(ch) || ch === "ー") return "kata";
  if (/\p{Script=Han}/u.test(ch) || ch === "々") return "kanji";
  return "other";
}

const isSep = (c: CharCls) => c === "space" || c === "punct";
const isContent = (c: CharCls) => c === "ascii" || c === "kata" || c === "kanji" || c === "other";

// ---- URL ----------------------------------------------------------------------

/** URL（全角文字や括弧、句読点の直前まで） */
export const URL_RE = /https?:\/\/[^\s<>"'`、。「」『』（）【】　-鿿＀-￯]+/g;

export function trimUrl(u: string): string {
  let s = u.replace(/[.,;:!?]+$/, "");
  if (s.endsWith(")") && !s.includes("(")) s = s.replace(/\)+$/, "").replace(/[.,;:!?]+$/, "");
  return s;
}

// ---- 語の種類（識別子・ブランチ名など） -----------------------------------------

/**
 * 丸ごと 1 語として扱う語の種類。前の語として一致させるときに、文字列が違っても種類が同じなら一致とみなす
 * （「@main を」の後ろに来やすい語は、「@develop を」の後ろにも来やすい）。
 */
export type AtomClass = "branch" | "commit" | "file" | "skill" | "url" | "num" | "ident";

const TOKEN_CLASS: Record<string, AtomClass> = { b: "branch", c: "commit", f: "file", s: "skill" };
const FILE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|rs|toml|ya?ml|css|scss|html?|py|go|java|kt|swift|c|h|cc|cpp|hpp|cs|rb|php|sh|ps1|bat|sql|txt|lock|xml|vue|svelte|ini|cfg|conf|env|lua|dart|ex|exs|zig|proto|graphql|csv|log)$/i;
const BRANCH_NAMES = new Set(["main", "master", "develop", "dev", "staging", "trunk", "release", "production", "prod"]);
const DOMAIN = /^([\w-]+\.)+(com|org|net|io|dev|jp|co|app|ai|me|so|sh)(\/\S*)?$/i;

/** 語の種類。ふつうの単語なら null */
export function atomClass(s: string): AtomClass | null {
  const tok = new RegExp(`^${TOKEN_RE.source}$`).exec(s);
  if (tok) return TOKEN_CLASS[tok[2]] ?? null;
  if (/^https?:\/\//i.test(s) || DOMAIN.test(s)) return "url";
  if (/^\/[\w:.-]+$/.test(s)) return "skill";
  if (/^[0-9a-f]{7,40}$/.test(s) && /\d/.test(s) && /[a-f]/.test(s)) return "commit";
  if (/^(#\d+|\d+([.,]\d+)*|v\d+(\.\d+)+)$/i.test(s)) return "num";
  if (FILE_EXT.test(s)) return "file";
  if (BRANCH_NAMES.has(s) || /^(origin\/)?[\w.-]+\/[\w./-]+$/.test(s)) return "branch";
  if (/[a-z][A-Z]|_|\(\)$/.test(s) || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(s) || /^[\w$]+\.[\w$.]+$/.test(s)) return "ident";
  return null;
}

// ---- 単語 -----------------------------------------------------------------------

interface Tok {
  from: number;
  to: number;
  t: string;
  /** 丸ごと 1 語のもの（英数字の並び、URL、参照トークン） */
  atom: boolean;
}

let segmenter: Intl.Segmenter | null | undefined;
function getSegmenter(): Intl.Segmenter | null {
  if (segmenter === undefined) {
    try {
      segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("ja", { granularity: "word" }) : null;
    } catch {
      segmenter = null;
    }
  }
  return segmenter;
}

/** 文字の種類の変わり目で区切る（Intl.Segmenter がないとき） */
function classRuns(text: string, from: number, to: number, out: Tok[]) {
  let i = from;
  while (i < to) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const c = charClass(ch);
    let j = i + ch.length;
    if (c !== "punct") {
      while (j < to) {
        const d = String.fromCodePoint(text.codePointAt(j)!);
        if (charClass(d) !== c) break;
        j += d.length;
      }
    }
    out.push({ from: i, to: j, t: text.slice(i, j), atom: false });
    i = j;
  }
}

function wordsOf(text: string, from: number, to: number, out: Tok[]) {
  if (from >= to) return;
  const seg = getSegmenter();
  if (!seg) return classRuns(text, from, to, out);
  for (const s of seg.segment(text.slice(from, to))) {
    out.push({ from: from + s.index, to: from + s.index + s.segment.length, t: s.segment, atom: false });
  }
}

/** 丸ごと 1 語にする範囲（参照トークン、URL、英数字・記号の並び） */
function atomRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  const free = (a: number, b: number) => !out.some(([x, y]) => a < y && x < b);
  if (text.includes("@[")) for (const m of text.matchAll(new RegExp(TOKEN_RE.source, "g"))) out.push([m.index!, m.index! + m[0].length]);
  for (const m of text.matchAll(URL_RE)) {
    const to = m.index! + trimUrl(m[0]).length;
    if (free(m.index!, to)) out.push([m.index!, to]);
  }
  for (const m of text.matchAll(/[\x21-\x7e]+/g)) {
    // 前後の括弧や句読点は外す（「(src/main.ts)」「main.ts,」）
    const core = m[0].replace(/^[(\[{<"'`]+/, "").replace(/[)\]}>"'`.,;:!?]+$/, "");
    if (!core) continue;
    // `foo()` の () は残す
    const from = m.index! + m[0].indexOf(core);
    let to = from + core.length;
    if (text.startsWith("()", to)) to += 2;
    // 参照トークンや URL と重なる部分は、重ならない部分だけを 1 語にする
    let a = from;
    for (const [x, y] of [...out].sort((p, q) => p[0] - q[0])) {
      if (y <= a || x >= to) continue;
      if (x > a && free(a, x)) out.push([a, x]);
      a = Math.max(a, y);
    }
    if (a < to && free(a, to)) out.push([a, to]);
  }
  return out.sort((p, q) => p[0] - q[0]);
}

function tokenize(text: string): Tok[] {
  const toks: Tok[] = [];
  let last = 0;
  for (const [a, b] of atomRanges(text)) {
    wordsOf(text, last, a, toks);
    toks.push({ from: a, to: b, t: text.slice(a, b), atom: true });
    last = b;
  }
  wordsOf(text, last, text.length, toks);
  return toks;
}

// ---- 文節にまとめる規則 -----------------------------------------------------------

// それだけで文節を始めるひらがなの語（連体詞・副詞・指示語・形式名詞など）
const HIRA_HEAD = ["この", "その", "あの", "どの", "こんな", "そんな", "すべて", "もう", "まず", "なるべく", "できるだけ", "それぞれ",
  "ほか", "ほとんど", "とりあえず", "もし", "ここ", "そこ", "どこ", "こと", "ところ", "もの", "とき", "ため", "あと", "さらに",
  "また", "ちょっと", "わから", "わかり", "わか", "いったん", "とにかく", "もっと", "いくつ", "どう"];
// 格助詞・係助詞の後ろでだけ文節を始めるもの（「テストが|ない」「ところが|あれば」）
const HIRA_AFTER_PARTICLE = ["ない", "なく", "ある", "あれ", "あり", "あっ", "なる", "なり", "なっ", "なら", "でき", "いい", "よく"];
// 連用形「〜く」の後ろで文節を始めるもの（「大きく|なり」）
const HIRA_AFTER_KU = ["なる", "なり", "なっ", "なら"];
const PARTICLES = ["を", "が", "は", "も", "に", "で", "と", "へ", "から", "まで", "より", "の"];
const CONJ = ["ので", "なので", "けど", "けれど", "のに", "ながら", "たら", "ば", "て", "で"];
const PREFIX = new Set(["ご", "お"]);
// 付属語（助詞・助動詞・補助動詞・活用語尾）の始まり。助詞の後ろのひらがながこれで始まらなければ内容語とみなす
const FUNC = ["の", "を", "が", "は", "も", "に", "で", "と", "へ", "や", "か", "ね", "よ", "な", "だ", "です", "ます", "まし", "ませ",
  "まで", "から", "より", "し", "す", "さ", "せ", "れ", "られ", "て", "た", "ない", "なかっ", "ば", "う", "よう", "そう", "らしい",
  "ん", "い", "ついて", "つい", "とし", "よる", "おい", "くだ", "ください", "ほしい", "み", "もら", "くれ", "あげ", "らえ"];
const NOUNISH = new Set(["こと", "ところ", "もの", "とき", "ため", "あと"]);
// 連体形の語尾（動詞のう段・た・い・な・じ・だ）
const RENTAI_END = /[うくすつぬむるぐぶたいなじだ]$/;

const startsFunc = (s: string) => FUNC.some((w) => s.startsWith(w));
const firstCls = (t: Tok) => (t.atom ? "ascii" : charClass(String.fromCodePoint(t.t.codePointAt(0)!)));
const lastCls = (t: Tok) => (t.atom ? "ascii" : charClass(t.t.at(-1)!));

/** toks[k] から新しい文節を始めるか */
function startsPhrase(text: string, toks: Tok[], k: number): boolean {
  const cur = toks[k];
  const prev = toks[k - 1];
  const t = cur.t;
  const p = prev.t;
  const c0 = firstCls(cur);
  const pEnd = lastCls(prev);
  if (isSep(c0)) return false;
  if (isSep(pEnd)) {
    // 「refreshToken を」のように、英数字の語と助詞のあいだの空白は文節の区切りにしない
    const pp = toks[k - 2];
    return !(c0 === "hira" && /^\s+$/.test(p) && pp?.atom && startsFunc(t) && !HIRA_HEAD.some((w) => t.startsWith(w)));
  }
  if (isContent(c0)) {
    // 漢字・カタカナ・英数字の続きは複合語（仕様書作成、E2Eテスト）
    if (pEnd !== "hira") return false;
    // 送り仮名 1 文字で終わる語の後ろの漢字（返り値、書き直す）
    if (c0 === "kanji" && /^\p{Script=Han}+[きしちみりぎび]$/u.test(p)) return false;
    // 接頭辞（ご確認、お願い）は接頭辞の前で切る
    if (PREFIX.has(p)) return false;
    return true;
  }
  // ひらがなで始まる語
  const next = toks[k + 1];
  if (PREFIX.has(t) && next && isContent(firstCls(next))) return true;
  const rest = text.slice(cur.from);
  const head = HIRA_HEAD.find((w) => rest.startsWith(w));
  if (head && (!NOUNISH.has(head) || RENTAI_END.test(p))) return true;
  const afterParticle = ["を", "が", "は", "も", "と", "か"].includes(p) || /^.+[がはも]$/.test(p);
  if (p === "に" && /^な[るりっら]/.test(rest)) return true;
  if (afterParticle && HIRA_AFTER_PARTICLE.some((w) => rest.startsWith(w))) return true;
  if (p.endsWith("く") && HIRA_AFTER_KU.some((w) => rest.startsWith(w))) return true;
  // 助詞の後ろの、付属語でないひらがなの語（「箇条書きで|まとめて」「動作確認まで|お願いします」）
  return (PARTICLES.includes(p) || afterParticle || CONJ.includes(p)) && !startsFunc(t);
}

export interface Phrase {
  from: number;
  /** 次の文節の始まり（句読点・空白を含む） */
  to: number;
  /** 先頭が丸ごと 1 語のもの（英数字・URL・参照トークン）なら、その終わり */
  atomTo: number;
  /** 先頭の語の種類（識別子、ブランチ名など）。ふつうの単語なら null */
  atom: AtomClass | null;
}

/** 文字列を文節に分ける */
export function phrases(text: string): Phrase[] {
  const toks = tokenize(text);
  const out: Phrase[] = [];
  for (let k = 0; k < toks.length; k++) {
    if (k === 0 || startsPhrase(text, toks, k)) {
      const t = toks[k];
      const prev = out[out.length - 1];
      if (prev) prev.to = t.from;
      out.push({ from: t.from, to: text.length, atomTo: t.atom ? t.to : t.from, atom: t.atom ? atomClass(t.t) : null });
    }
  }
  // 行頭の空白は最初の文節に含める
  if (out.length && out[0].from > 0) out[0].from = 0;
  return out;
}

/** 文節の始まりの位置（0 を含む） */
export function phraseStarts(text: string): number[] {
  return phrases(text).map((p) => p.from);
}

const SEP_RE = new RegExp(`[\\s${[...PUNCT].map((c) => c.replace(/[\\\]\[^-]/g, "\\$&")).join("")}]`, "gu");

/** 句読点・空白を除いた長さ（文字数） */
export function visibleLength(s: string): number {
  let n = 0;
  for (const _ of s.replace(SEP_RE, "")) n++;
  return n;
}

/** 句読点・空白で終わるか */
export function endsWithSep(s: string): boolean {
  const ch = [...s].at(-1);
  return !!ch && isSep(charClass(ch));
}
