// 小さな DOM ヘルパー

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, unknown>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  children: Child | Child[] = [],
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2), v as EventListener);
    } else if (k === "hidden") {
      el.hidden = Boolean(v);
    } else if (k === "value" && "value" in el) {
      (el as HTMLInputElement).value = String(v);
    } else if (k === "checked" && "checked" in el) {
      (el as HTMLInputElement).checked = Boolean(v);
    } else {
      el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c);
  }
  return el;
}

/** 文字単位（コードポイント）の範囲に <mark> を付ける */
export function highlight(text: string, ranges: [number, number][]): (Node | string)[] {
  if (!ranges.length) return [text];
  const chars = Array.from(text);
  const out: (Node | string)[] = [];
  let pos = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a < pos) continue;
    if (a > pos) out.push(chars.slice(pos, a).join(""));
    out.push(h("mark", {}, chars.slice(a, b).join("")));
    pos = b;
  }
  if (pos < chars.length) out.push(chars.slice(pos).join(""));
  return out;
}

export function relativeTime(ms: number, now = Date.now()): string {
  const d = Math.max(0, now - ms);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (d < min) return "今";
  if (d < hour) return `${Math.floor(d / min)}分前`;
  if (d < day) return `${Math.floor(d / hour)}時間前`;
  if (d < 2 * day) return "昨日";
  if (d < 7 * day) return `${Math.floor(d / day)}日前`;
  if (d < 30 * day) return `${Math.floor(d / (7 * day))}週間前`;
  if (d < 365 * day) return `${Math.floor(d / (30 * day))}か月前`;
  return `${Math.floor(d / (365 * day))}年前`;
}
