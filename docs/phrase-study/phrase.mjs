// 文節（フレーズ）区切りの試作。返すのは文節の始まりの位置（0 は含めない）。
// 句読点・空白は前の文節に付く。

const PUNCT = new Set([..."、。，．・「」『』（）()[]{}<>\"'`,;!?！？：；…【】〈〉《》〔〕“”‘’"]);

export function cls(ch) {
  if (/\s/.test(ch)) return "space";
  if (PUNCT.has(ch)) return "punct";
  if (ch.codePointAt(0) < 0x80) return "ascii";
  if (/\p{Script=Hiragana}/u.test(ch)) return "hira";
  if (/\p{Script=Katakana}/u.test(ch) || ch === "ー") return "kata";
  if (/\p{Script=Han}/u.test(ch) || ch === "々") return "kanji";
  return "other";
}
const isContentCls = (c) => c === "ascii" || c === "kata" || c === "kanji" || c === "other";
const isSep = (c) => c === "space" || c === "punct";

// ---- M0: 今の実装（文字の種類の変わり目） --------------------------------------
export function baseline(text) {
  const out = [];
  let prev = null;
  for (let i = 0; i < text.length; i++) {
    let c = cls(text[i]);
    if (text[i] === "ー" && prev === "hira") c = "hira";
    if (i > 0 && !isSep(c) && (c !== prev || c === "punct")) out.push(i);
    prev = c;
  }
  return out;
}

// ---- 共通の語彙 ------------------------------------------------------------------
// それだけで文節を始めるひらがなの語（連体詞・副詞・形式名詞・指示語など）
const HIRA_HEAD = ["この", "その", "あの", "どの", "こんな", "そんな", "すべて", "もう", "まず", "まずは", "なるべく",
  "できるだけ", "それぞれ", "ほか", "ほとんど", "とりあえず", "もし", "ここ", "そこ", "どこ", "こと", "ところ", "もの",
  "とき", "ため", "あと", "さらに", "また", "ちょっと", "少し", "わから", "わかり", "わか"];
// 格助詞・係助詞の後ろでだけ文節を始めるもの（「テストが|ない」「ところが|あれば」）
const HIRA_AFTER_PARTICLE = ["ない", "なく", "ある", "あれ", "あり", "あっ", "なる", "なり", "なっ", "なら", "でき", "いい", "よく"];
// 連用形「〜く」の後ろで文節を始めるもの（「大きく|なり」）
const HIRA_AFTER_KU = ["なる", "なり", "なっ", "なら"];
const PARTICLES = ["を", "が", "は", "も", "に", "で", "と", "へ", "から", "まで", "より", "の"];
const PREFIX = new Set(["ご", "お"]);
// 付属語（助詞・助動詞・補助動詞・活用語尾）の始まり。助詞の後ろに来たひらがながこれで始まらなければ内容語とみなす
const FUNC = ["の", "を", "が", "は", "も", "に", "で", "と", "へ", "や", "か", "ね", "よ", "な", "だ", "です", "ます", "まし",
  "ませ", "まで", "から", "より", "し", "す", "さ", "せ", "れ", "られ", "て", "た", "ない", "なかっ", "ば", "う", "よう",
  "そう", "らしい", "ん", "い", "ついて", "つい", "とし", "よる", "より", "おい", "くだ", "ください", "ほしい", "み", "もら", "くれ", "あげ", "らえ"];
const CONJ = ["ので", "なので", "けど", "けれど", "のに", "ながら", "たら", "ば", "て", "で"];
const startsFunc = (s) => FUNC.some((w) => s.startsWith(w));
// 形式名詞などは連体形（動詞のう段・た・い・な・じ・だ）の後ろでだけ切る
const NOUNISH = new Set(["こと", "ところ", "もの", "とき", "ため", "あと"]);
const RENTAI_END = /[うくすつぬむるぐぶたいなじだ]$/;

// ---- A: 文字の種類＋規則（辞書なし） -------------------------------------------
export function heuristic(text) {
  // 同じ種類の文字の並び
  const runs = [];
  for (let i = 0; i < text.length; i++) {
    let c = cls(text[i]);
    const last = runs[runs.length - 1];
    if (text[i] === "ー" && last?.c === "hira") c = "hira";
    if (last && last.c === c && c !== "punct") last.to = i + 1;
    else runs.push({ from: i, to: i + 1, c });
  }
  const out = new Set();
  for (let k = 1; k < runs.length; k++) {
    const r = runs[k];
    const p = runs[k - 1];
    if (isSep(r.c)) continue;
    if (isSep(p.c)) { out.add(r.from); continue; }
    if (isContentCls(r.c)) {
      if (p.c !== "hira") continue; // 漢字・カタカナ・英数字の続き（複合語）
      const ph = text.slice(p.from, p.to);
      // 送り仮名 1 文字を挟んだ複合語（書き直す、使い方）
      if (ph.length === 1 && !PARTICLES.includes(ph) && k >= 2 && runs[k - 2].c === "kanji" && r.c === "kanji") continue;
      // 接頭辞 ご・お は後ろに付ける
      if (PREFIX.has(ph.at(-1)) && (ph.length === 1 || PARTICLES.some((x) => ph.slice(0, -1).endsWith(x)))) {
        if (ph.length > 1 || (k >= 2 && !isSep(runs[k - 2].c))) out.add(p.to - 1);
        continue;
      }
      out.add(r.from);
      continue;
    }
    // ひらがなの並び：中で切れるところを探す
    splitHiraRun(text, r, k === 0 || isSep(p.c), out);
  }
  // ひらがなで始まる行・句読点の後ろ
  for (let k = 0; k < runs.length; k++) {
    if (runs[k].c === "hira" && (k === 0 || isSep(runs[k - 1].c))) splitHiraRun(text, runs[k], true, out);
  }
  return [...out].filter((x) => x > 0).sort((a, b) => a - b);
}

function splitHiraRun(text, r, atHead, out) {
  const s = text.slice(r.from, r.to);
  for (let i = atHead ? 1 : 0; i < s.length; i++) {
    const rest = s.slice(i);
    const prevText = text.slice(0, r.from + i);
    if (i > 0 || !atHead) {
      if (HIRA_HEAD.some((w) => rest.startsWith(w))) {
        const w = HIRA_HEAD.find((w) => rest.startsWith(w));
        if (!NOUNISH.has(w) && PARTICLES.some((x) => prevText.endsWith(x))) { out.add(r.from + i); continue; }
        if (NOUNISH.has(w) && RENTAI_END.test(prevText)) { out.add(r.from + i); continue; }
      }
      if (HIRA_AFTER_PARTICLE.some((w) => rest.startsWith(w)) && /[をがはもとか]$/.test(prevText)) { out.add(r.from + i); continue; }
      if (HIRA_AFTER_KU.some((w) => rest.startsWith(w)) && prevText.endsWith("く")) { out.add(r.from + i); continue; }
    }
  }
}

// ---- B: Intl.Segmenter（ICU の辞書）＋規則 ----------------------------------------
const seg = new Intl.Segmenter("ja", { granularity: "word" });

/** ICU の単語に分ける。英数字・記号の並び（パス、ファイル名、識別子）は丸ごと 1 つ */
export function icuTokens(text) {
  const toks = [];
  const re = /[\x21-\x7e]+/g;
  let last = 0;
  const pushIcu = (from, to) => {
    for (const s of seg.segment(text.slice(from, to))) toks.push({ from: from + s.index, to: from + s.index + s.segment.length, t: s.segment });
  };
  for (const m of text.matchAll(re)) {
    if (m.index > last) pushIcu(last, m.index);
    // 先頭・末尾の括弧や句読点は外す
    const core = m[0].replace(/^[(\[{<"'`]+/, "").replace(/[)\]}>"'`.,;:!?]+$/, "");
    const off = m[0].indexOf(core);
    if (off > 0) pushIcu(m.index, m.index + off);
    if (core) toks.push({ from: m.index + off, to: m.index + off + core.length, t: core });
    if (off + core.length < m[0].length) pushIcu(m.index + off + core.length, m.index + m[0].length);
    last = m.index + m[0].length;
  }
  if (last < text.length) pushIcu(last, text.length);
  return toks;
}

export function icu(text) {
  const toks = icuTokens(text);
  const out = [];
  for (let k = 1; k < toks.length; k++) {
    const t = toks[k].t;
    const p = toks[k - 1].t;
    const c0 = cls(t[0]);
    const pEnd = cls(p.at(-1));
    if (isSep(c0)) continue;
    if (isSep(pEnd)) { out.push(toks[k].from); continue; }
    const pp = k >= 2 ? toks[k - 2].t : "";
    if (isContentCls(c0)) {
      if (pEnd !== "hira") continue; // 複合語
      if (c0 === "kanji" && /^\p{Script=Han}+[きしちみりぎび]$/u.test(p)) continue;
      // 接頭辞 ご・お：前の語の後ろでなく接頭辞の前で切る
      if (PREFIX.has(p)) {
        if (k >= 2 && !isSep(cls(pp.at(-1)))) out.push(toks[k - 1].from);
        continue;
      }
      out.push(toks[k].from);
      continue;
    }
    // ひらがなで始まる語
    if (PREFIX.has(t) && k + 1 < toks.length && isContentCls(cls(toks[k + 1].t[0]))) continue; // 上で扱う
    const rest = text.slice(toks[k].from);
    const head = HIRA_HEAD.find((w) => rest.startsWith(w));
    if (head && (!NOUNISH.has(head) || RENTAI_END.test(p))) { out.push(toks[k].from); continue; }
    const afterParticle = ["を", "が", "は", "も", "と", "か"].includes(p) || /^.+[がはも]$/.test(p);
    if (p === "に" && /^な[るりっら]/.test(rest)) { out.push(toks[k].from); continue; }
    if (HIRA_AFTER_PARTICLE.some((w) => rest.startsWith(w)) && afterParticle) { out.push(toks[k].from); continue; }
    if (HIRA_AFTER_KU.some((w) => rest.startsWith(w)) && p.endsWith("く")) { out.push(toks[k].from); continue; }
    // 助詞の後ろの、付属語でないひらがなの語（「箇条書きで|まとめて」「動作確認まで|お願いします」）
    if ((PARTICLES.includes(p) || afterParticle || CONJ.includes(p)) && !startsFunc(t)) { out.push(toks[k].from); continue; }
  }
  return out;
}

// ---- 評価 -------------------------------------------------------------------------
export function gold(line) {
  const text = line.replaceAll("|", "");
  const b = [];
  let n = 0;
  for (const ch of line) {
    if (ch === "|") b.push(n);
    else n += ch.length;
  }
  return { text, b };
}

export function score(lines, fn) {
  let tp = 0, fp = 0, fn_ = 0, exact = 0;
  const errs = [];
  for (const l of lines) {
    const { text, b } = gold(l);
    const got = fn(text);
    const G = new Set(b), P = new Set(got);
    let ok = true;
    for (const x of P) if (G.has(x)) tp++; else { fp++; ok = false; }
    for (const x of G) if (!P.has(x)) { fn_++; ok = false; }
    if (ok) exact++;
    else errs.push(show(text, got) + "   ← 正解 " + l);
  }
  const P = tp / (tp + fp), R = tp / (tp + fn_);
  return { P, R, F: (2 * P * R) / (P + R), exact: exact / lines.length, errs };
}

export function show(text, bounds) {
  let s = "", last = 0;
  for (const b of bounds) { s += text.slice(last, b) + "|"; last = b; }
  return s + text.slice(last);
}
