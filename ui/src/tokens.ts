// 本文中の参照トークン（Rust の drafter-core::token と同じ形式）
//   @[ラベル](種類://リポジトリ/値)

export type RefKind = "b" | "c" | "f" | "s";

export interface RefToken {
  kind: RefKind;
  repo: string;
  value: string;
  label: string;
}

export const TOKEN_RE = /@\[([^\]\n]*)\]\(([bcfs]):\/\/([^/)\n]*)\/([^)\n]*)\)/g;

function enc(s: string, extra: string[]): string {
  let out = "";
  for (const ch of s) {
    if (ch === "%" || ch === "\n" || ch === "\r" || ch === ")" || ch === "]" || extra.includes(ch)) {
      for (const b of new TextEncoder().encode(ch)) out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    } else out += ch;
  }
  return out;
}

function dec(s: string): string {
  const bytes: number[] = [];
  const raw = new TextEncoder().encode(s);
  for (let i = 0; i < raw.length; i++) {
    const isHex = (b: number) => (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
    if (raw[i] === 37 && i + 2 < raw.length && isHex(raw[i + 1]) && isHex(raw[i + 2])) {
      bytes.push(parseInt(String.fromCharCode(raw[i + 1], raw[i + 2]), 16));
      i += 2;
    } else bytes.push(raw[i]);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

export function encodeToken(t: RefToken): string {
  return `@[${enc(t.label, ["["])}](${t.kind}://${enc(t.repo, ["/", "("])}/${enc(t.value, ["("])})`;
}

export interface TokenMatch {
  from: number;
  to: number;
  token: RefToken;
}

export function parseTokens(body: string): TokenMatch[] {
  const out: TokenMatch[] = [];
  for (const m of body.matchAll(TOKEN_RE)) {
    out.push({
      from: m.index!,
      to: m.index! + m[0].length,
      token: { label: dec(m[1]), kind: m[2] as RefKind, repo: dec(m[3]), value: dec(m[4]) },
    });
  }
  return out;
}

export function decodeTokenText(raw: string): RefToken | null {
  const m = parseTokens(raw);
  return m.length === 1 && m[0].from === 0 && m[0].to === raw.length ? m[0].token : null;
}

/** チップをラベルにしたプレーンテキスト */
export function renderLabels(body: string): string {
  let out = "";
  let last = 0;
  for (const m of parseTokens(body)) {
    out += body.slice(last, m.from) + m.token.label;
    last = m.to;
  }
  return out + body.slice(last);
}

export const KIND_NAMES: Record<RefKind, string> = {
  b: "ブランチ",
  c: "コミット",
  f: "ファイル",
  s: "スキル",
};
