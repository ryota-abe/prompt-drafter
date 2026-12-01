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

/** 線で描く 24x24 のアイコン。d は path の d 属性 */
export function icon(paths: string[], size = 16): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

export const pinSvg = (size = 16) => icon(["M12 17v5M5 17h14l-2-4V5H7v8z"], size);
/** 箱にしまう */
export const archiveSvg = (size = 16) => icon(["M3 4h18v4H3z", "M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8", "M10 12h4"], size);
/** 箱から取り出す */
export const unarchiveSvg = (size = 16) => icon(["M3 4h18v4H3z", "M5 8v11a1 1 0 0 0 1 1h3M19 8v11a1 1 0 0 1-1 1h-3", "M9 15l3-3 3 3M12 12v9"], size);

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

/**
 * 一覧で選んだ項目を見える位置までスクロールする。端の手前で止めず、前後の項目も見えるように
 * margin（既定は項目 1 つ分）の余白を残す。
 */
export function revealWithMargin(el: Element | null | undefined, margin?: number) {
  if (!(el instanceof HTMLElement)) return;
  let box = el.parentElement;
  while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  if (!box) return;
  const r = el.getBoundingClientRect();
  const top = box.getBoundingClientRect().top + box.clientTop;
  const bottom = top + box.clientHeight;
  // 一覧が低くて上下の余白が取れないときは、項目が真ん中に来る程度にとどめる
  const m = Math.min(margin ?? r.height, Math.max(0, (box.clientHeight - r.height) / 2));
  if (r.top < top + m) box.scrollTop -= top + m - r.top;
  else if (r.bottom > bottom - m) box.scrollTop += r.bottom - (bottom - m);
}
