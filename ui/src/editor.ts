// CodeMirror 6 のエディタ。参照トークンをチップで表示し、`@` で参照を、`/` でスキルを補完する。

import { EditorState, Prec, StateField, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
  keymap,
  placeholder,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import type { Backend, Candidate, Kind } from "./api";
import { KIND_NAMES, type RefToken, TOKEN_RE, decodeTokenText } from "./tokens";
import { h, highlight, relativeTime } from "./dom";

// ---- タイトル行 ---------------------------------------------------------------

// コミットメッセージと同じく、空行を除いた1行目をタイトルとして扱う。見出しとわかるよう太字にする。
function titleDecorations(doc: Text): DecorationSet {
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (line.text.trim()) return Decoration.set([Decoration.line({ class: "cm-title-line" }).range(line.from)]);
  }
  return Decoration.none;
}

const titleLine = StateField.define<DecorationSet>({
  create: (state) => titleDecorations(state.doc),
  update: (deco, tr) => (tr.docChanged ? titleDecorations(tr.state.doc) : deco),
  provide: (f) => EditorView.decorations.from(f),
});

// ---- チップ -----------------------------------------------------------------

class ChipWidget extends WidgetType {
  constructor(readonly tok: RefToken) {
    super();
  }
  eq(other: ChipWidget) {
    return (
      other.tok.kind === this.tok.kind &&
      other.tok.label === this.tok.label &&
      other.tok.value === this.tok.value &&
      other.tok.repo === this.tok.repo
    );
  }
  toDOM() {
    const t = this.tok;
    const where = t.repo ? `${t.repo}: ${t.value}` : t.value;
    return h("span", { class: `chip chip-${t.kind}`, title: `${KIND_NAMES[t.kind]} · ${where}` }, t.label);
  }
  ignoreEvent() {
    return false;
  }
}

const chipMatcher = new MatchDecorator({
  regexp: new RegExp(TOKEN_RE.source, "g"),
  decoration: (m) => {
    const tok = decodeTokenText(m[0]);
    return tok ? Decoration.replace({ widget: new ChipWidget(tok) }) : null;
  },
});

const chips = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = chipMatcher.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = chipMatcher.updateDeco(u, this.decorations);
    }
  },
  {
    decorations: (v) => v.decorations,
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.decorations ?? Decoration.none),
  },
);

// ---- `@` と `/` の検出 -----------------------------------------------------

const LETTER_KIND: Record<string, Kind> = { b: "branch", c: "commit", f: "file", s: "skill", n: "fragment" };
const KIND_ORDER: (string | null)[] = [null, "b", "c", "f", "s", "n"];
const TAB_LABELS: Record<string, string> = { "": "すべて", b: "b ブランチ", c: "c コミット", f: "f ファイル", s: "s スキル", n: "n 断片" };

export interface AtQuery {
  from: number;
  to: number;
  letter: string | null;
  query: string;
  /** 行頭か空白の直後の `/` で始めたスキルの補完 */
  slash?: boolean;
}

/** カーソル直前の `@` 補完の問い合わせを取り出す。`@c リトライ` のように種類を指定すると空白も含められる */
export function findAtQuery(lineBefore: string, lineFrom: number): AtQuery | null {
  const withKind = /(^|[^\w@])@([bcfsn])(?: ([^@\n]{0,60}))?$/.exec(lineBefore);
  if (withKind && !/ {2}$/.test(withKind[3] ?? "")) {
    const from = lineFrom + withKind.index + withKind[1].length;
    return { from, to: lineFrom + lineBefore.length, letter: withKind[2], query: withKind[3] ?? "" };
  }
  const plain = /(^|[^\w@])@([^\s@[\]()]{0,60})$/.exec(lineBefore);
  if (plain) {
    const from = lineFrom + plain.index + plain[1].length;
    return { from, to: lineFrom + lineBefore.length, letter: null, query: plain[2] };
  }
  // `src/lib` や `https://` のように語の途中の `/` では出さない
  const slash = /(^|\s)\/([^\s/@[\]()]{0,60})$/.exec(lineBefore);
  if (slash) {
    const from = lineFrom + slash.index + slash[1].length;
    return { from, to: lineFrom + lineBefore.length, letter: "s", query: slash[2], slash: true };
  }
  return null;
}

export interface EditorOptions {
  backend: Backend;
  workspaceId: () => string | null;
  onChange: (doc: string) => void;
  /** Shift+Enter：挿入と同時に断片としても保存する */
  onSaveAsFragment: (body: string) => void;
  /** 取得中のリポジトリがあるか（候補が空のときの表示用） */
  syncing: () => boolean;
}

class AtPopup {
  active: AtQuery | null = null;
  items: Candidate[] = [];
  selected = 0;
  dismissedAt: number | null = null;
  seq = 0;
  timer: number | undefined;
  dom: HTMLElement;
  loading = false;

  constructor(
    readonly view: EditorView,
    readonly opts: EditorOptions,
  ) {
    this.dom = h("div", { class: "at-popup", role: "listbox", hidden: true });
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    document.body.appendChild(this.dom);
  }

  /** 見えているときだけキー操作を奪う（`/` の候補がなく隠しているときは素通しにする） */
  get open() {
    return this.active !== null && !this.dom.hidden;
  }

  update(u: ViewUpdate) {
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) return;
    const raw = this.compute(u.state);
    if (!raw) this.dismissedAt = null;
    const q = raw && raw.from !== this.dismissedAt && u.view.hasFocus ? raw : null;
    if (!q) {
      this.close();
      return;
    }
    const prev = this.active;
    this.active = q;
    if (!prev || prev.letter !== q.letter || prev.query !== q.query || prev.from !== q.from || prev.slash !== q.slash) this.fetch();
    else this.position();
  }

  compute(state: EditorState): AtQuery | null {
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const line = state.doc.lineAt(sel.head);
    return findAtQuery(line.text.slice(0, sel.head - line.from), line.from);
  }

  fetch() {
    const q = this.active!;
    const ws = this.opts.workspaceId();
    const my = ++this.seq;
    this.loading = true;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(async () => {
      if (!ws) return;
      try {
        const items = await this.opts.backend.complete(ws, q.letter ? LETTER_KIND[q.letter] : null, q.query);
        if (my !== this.seq || !this.active) return;
        this.items = items;
        this.selected = 0;
        this.loading = false;
        this.render();
      } catch (e) {
        console.error(e);
      }
    }, 40);
    if (!this.items.length) this.render();
  }

  close() {
    this.active = null;
    this.items = [];
    this.seq++;
    this.dom.hidden = true;
  }

  dismiss() {
    if (this.active) this.dismissedAt = this.active.from;
    this.close();
  }

  move(d: number) {
    if (!this.items.length) return;
    this.selected = (this.selected + d + this.items.length) % this.items.length;
    this.render();
    this.dom.querySelector(".at-item.selected")?.scrollIntoView({ block: "nearest" });
  }

  setKind(letter: string | null) {
    const q = this.active;
    if (!q) return;
    const text = letter ? `@${letter} ${q.query}` : `@${q.query.replace(/\s+/g, "")}`;
    this.view.dispatch({
      changes: { from: q.from, to: q.to, insert: text },
      selection: { anchor: q.from + text.length },
    });
  }

  cycleKind(d: number) {
    const q = this.active;
    if (!q) return;
    const i = KIND_ORDER.indexOf(q.letter);
    this.setKind(KIND_ORDER[(i + d + KIND_ORDER.length) % KIND_ORDER.length]);
  }

  accept(alsoSave: boolean) {
    const q = this.active;
    const item = this.items[this.selected];
    if (!q || !item) return;
    let text = item.insert;
    const next = this.view.state.doc.sliceString(q.to, q.to + 1);
    if (item.kind !== "fragment" && next !== " " && next !== "\n") text += " ";
    this.view.dispatch({
      changes: { from: q.from, to: q.to, insert: text },
      selection: { anchor: q.from + text.length },
      userEvent: "input.complete",
    });
    this.close();
    const ws = this.opts.workspaceId();
    if (item.fragmentId) this.opts.backend.touchFragment(item.fragmentId);
    else if (ws) this.opts.backend.touchRef(ws, item.insert);
    if (alsoSave && item.kind !== "fragment") this.opts.onSaveAsFragment(item.insert);
  }

  render() {
    const q = this.active;
    if (!q) return;
    // `/` はパスや区切りとしてもよく打つので、スキルが見つからないときは何も出さない
    if (q.slash && !this.items.length) {
      this.dom.hidden = true;
      return;
    }
    const tabs = h(
      "div",
      { class: "at-tabs" },
      KIND_ORDER.map((l) =>
        h(
          "button",
          {
            class: "at-tab" + (l === q.letter ? " on" : ""),
            type: "button",
            tabindex: "-1",
            onclick: () => this.setKind(l),
          },
          TAB_LABELS[l ?? ""],
        ),
      ),
    );
    const list = h("div", { class: "at-list" });
    let section = "";
    this.items.forEach((it, i) => {
      if (it.section !== section) {
        section = it.section;
        list.append(h("div", { class: "at-section" }, section));
      }
      list.append(this.renderItem(it, i));
    });
    if (!this.items.length) {
      const msg = this.loading ? "検索中…" : this.opts.syncing() ? "リポジトリを取得中です。しばらくお待ちください" : "候補がありません";
      list.append(h("div", { class: "at-empty" }, msg));
    }
    const foot = h("div", { class: "at-foot" }, [
      h("span", {}, "Enter 挿入"),
      h("span", {}, "Shift+Enter 断片にも保存"),
      h("span", {}, "Tab 種類を切替"),
    ]);
    this.dom.replaceChildren(tabs, list, foot);
    this.dom.hidden = false;
    this.position();
  }

  renderItem(it: Candidate, i: number) {
    const mono = it.kind !== "fragment" || (it.pinned && it.detail !== null && it.section.includes("ピン留め"));
    const children: (Node | string)[] = [];
    if (it.pinned) children.push(h("span", { class: "pin-icon", "aria-hidden": "true" }, pinSvg(12)));
    children.push(h("span", { class: "at-label" + (mono ? " mono" : "") }, highlight(it.label, it.labelHighlights)));
    if (it.detail) children.push(h("span", { class: "at-detail" }, highlight(it.detail, it.detailHighlights)));
    else children.push(h("span", { class: "at-detail" }));
    if (it.time) children.push(h("span", { class: "at-time" }, relativeTime(it.time * 1000)));
    if (it.repo) children.push(h("span", { class: "repo-pill mono" }, it.repo));
    const row = h(
      "div",
      {
        class: "at-item" + (i === this.selected ? " selected" : "") + ` k-${it.kind}`,
        role: "option",
        "aria-selected": String(i === this.selected),
        onmousemove: () => {
          if (this.selected !== i) {
            this.selected = i;
            this.render();
          }
        },
        onclick: (e: MouseEvent) => {
          this.selected = i;
          this.accept(e.shiftKey);
        },
      },
      children,
    );
    return row;
  }

  position() {
    const q = this.active;
    if (!q) return;
    this.view.requestMeasure({
      read: (view) => view.coordsAtPos(q.from),
      write: (coords) => {
        if (!coords) return;
        const width = Math.min(520, window.innerWidth - 16);
        const left = Math.max(8, Math.min(coords.left - 12, window.innerWidth - width - 8));
        const below = window.innerHeight - coords.bottom - 8;
        const above = coords.top - 8;
        this.dom.style.width = `${width}px`;
        this.dom.style.left = `${left}px`;
        if (below >= 180 || below >= above) {
          this.dom.style.top = `${coords.bottom + 4}px`;
          this.dom.style.bottom = "";
          this.dom.style.maxHeight = `${Math.max(120, below)}px`;
        } else {
          this.dom.style.top = "";
          this.dom.style.bottom = `${window.innerHeight - coords.top + 4}px`;
          this.dom.style.maxHeight = `${Math.max(120, above)}px`;
        }
      },
    });
  }

  destroy() {
    this.dom.remove();
  }
}

export function pinSvg(size = 16) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M12 17v5M5 17h14l-2-4V5H7v8z");
  svg.append(p);
  return svg;
}

export interface DraftEditor {
  view: EditorView;
  setDoc(text: string): void;
  getDoc(): string;
  getSelection(): string;
  focus(): void;
  popupOpen(): boolean;
  closePopup(): void;
}

export function createEditor(parent: HTMLElement, opts: EditorOptions): DraftEditor {
  let popupRef: AtPopup | null = null;
  const at = ViewPlugin.define((view) => {
    popupRef = new AtPopup(view, opts);
    return popupRef;
  });
  const popupKeys = Prec.highest(
    keymap.of([
      { key: "ArrowDown", run: () => (popupRef?.open ? (popupRef.move(1), true) : false) },
      { key: "ArrowUp", run: () => (popupRef?.open ? (popupRef.move(-1), true) : false) },
      { key: "Enter", run: () => (popupRef?.open && popupRef.items.length ? (popupRef.accept(false), true) : false) },
      { key: "Shift-Enter", run: () => (popupRef?.open && popupRef.items.length ? (popupRef.accept(true), true) : false) },
      { key: "Tab", run: () => (popupRef?.open ? (popupRef.cycleKind(1), true) : false) },
      { key: "Shift-Tab", run: () => (popupRef?.open ? (popupRef.cycleKind(-1), true) : false) },
      { key: "Escape", run: () => (popupRef?.open ? (popupRef.dismiss(), true) : false) },
    ]),
  );
  const extensions = [
    history(),
    popupKeys,
    keymap.of([...defaultKeymap.filter((b) => b.key !== "Mod-Enter"), ...historyKeymap]),
    EditorView.lineWrapping,
    placeholder("1行目がタイトルになります。@ で参照・断片、/ でスキルを挿入"),
    titleLine,
    chips,
    at,
    EditorView.updateListener.of((u) => {
      if (u.docChanged) opts.onChange(u.state.doc.toString());
    }),
    EditorView.contentAttributes.of({ "aria-label": "プロンプト本文" }),
  ];
  const view = new EditorView({ parent, state: EditorState.create({ doc: "", extensions }) });
  return {
    view,
    setDoc(text) {
      popupRef?.close();
      view.setState(EditorState.create({ doc: text, extensions, selection: { anchor: text.length } }));
    },
    getDoc: () => view.state.doc.toString(),
    getSelection() {
      const s = view.state.selection.main;
      return view.state.doc.sliceString(s.from, s.to);
    },
    focus: () => view.focus(),
    popupOpen: () => !!popupRef?.open,
    closePopup: () => popupRef?.dismiss(),
  };
}
