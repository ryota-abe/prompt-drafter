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

const pad = (n: number) => String(n).padStart(2, "0");

/** 一覧用の短い表示。今日なら hh:mm、今年なら mm/dd、それより前は yyyy/mm/dd */
export function shortTime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(now);
  if (d.getFullYear() !== n.getFullYear()) return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  if (d.getMonth() !== n.getMonth() || d.getDate() !== n.getDate()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** ホバー用の詳細表示（yyyy/mm/dd hh:mm:ss） */
export function fullTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 短い表示の `<time>` 要素。ホバーで詳細な日時を出す */
export function timeEl(ms: number, attrs: Attrs = {}): HTMLTimeElement {
  return h("time", { ...attrs, datetime: new Date(ms).toISOString(), title: fullTime(ms) }, shortTime(ms));
}
