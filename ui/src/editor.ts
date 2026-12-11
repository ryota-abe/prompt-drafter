// CodeMirror 6 のエディタ。過去の入力（断片の本文）から、文節単位の予測（ゴーストテキストと候補の一覧、↑↓・Enter・Tab）と
// 一覧（Ctrl+Space）で補完する。行頭か空白の直後で / を打つと、過去に打ったスキル名を一覧に出す。2 つの一覧は同時には出さず、見た目とキー操作（↑↓ で選ぶ、Tab・Enter で確定、Esc で閉じる）をそろえる。

import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, type Text, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { type Ghost, KIND_ORDER as HIST_KIND_ORDER, PREDICT_LIMIT, type SkillItem, type SuggestIndex, type SuggestItem, type SuggestKind, insertText, isQueryChar, listQueryFrom, nextWordLength } from "./suggest";
import { h, revealWithMargin } from "./dom";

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

// ---- カーソルの前後の余白 ---------------------------------------------------

/** カーソルを見える位置までスクロールするとき、上下に残す行数 */
const CURSOR_MARGIN_LINES = 2;

/**
 * カーソルを動かしてスクロールするとき、端に着く前にスクロールを始めて前後の行が見えるようにする。
 * cursorScrollMargin は固定の px なので、文字サイズとエディタの高さに合わせてここで余白を決める。
 */
function withCursorMargin(trs: readonly Transaction[], view: EditorView): readonly Transaction[] {
  if (!trs.some((tr) => tr.scrollIntoView)) return trs;
  const last = trs[trs.length - 1].state;
  const main = last.selection.main;
  const range = main.empty ? main : EditorSelection.cursor(main.head, main.head > main.anchor ? -1 : 1);
  return [...trs, last.update({ effects: EditorView.scrollIntoView(range, { yMargin: cursorMargin(view) }) })];
}

function cursorMargin(view: EditorView): number {
  const lineHeight = view.defaultLineHeight;
  // エディタが低くて余白が取れないときは、カーソルの行が真ん中に来る程度にとどめる
  return Math.max(5, Math.min(lineHeight * CURSOR_MARGIN_LINES, (view.scrollDOM.clientHeight - lineHeight) / 2));
}

/** エディタの下端に浮いている要素とカーソルの行の間に空ける px */
const OVERLAY_GAP = 6;

/**
 * エディタの下端に浮いている要素（コピーのボタン）にカーソルの行が隠れないよう、下側の余白を広げる。
 * 上下の余白（cursorMargin）で足りないぶんだけを足すので、ボタンが低ければ何もしない。
 */
function overlayMargin(overlay: () => Element | null) {
  return EditorView.scrollMargins.of((view) => {
    const el = overlay();
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.height) return null;
    const covered = view.scrollDOM.getBoundingClientRect().bottom - r.top + OVERLAY_GAP;
    const m = cursorMargin(view);
    // エディタが低いときは、上の余白とカーソルの行が収まる範囲にとどめる
    const room = view.scrollDOM.clientHeight - view.defaultLineHeight - 2 * m;
    const bottom = Math.min(covered - m, room);
    return bottom > 0 ? { bottom } : null;
  });
}

export interface EditorOptions {
  onChange: (doc: string) => void;
  /** 過去の入力からの補完 */
  history?: HistoryOptions;
  /** 長い行を折り返すか（既定は折り返す） */
  wrap?: boolean;
  /** エディタの下端に重ねて浮かせている要素（コピーのボタン）。カーソルの行がその下に隠れないようにスクロールする */
  overlay?: () => Element | null;
  /** # を打ってタグを選ぶ */
  tags?: TagOptions;
}

export interface TagOptions {
  /** 使われているタグと、付いている断片の数（多い順） */
  all: () => { tag: string; count: number }[];
  /** 今の断片に付いているタグ */
  current: () => string[];
  /** タグを選んだ（今の断片に付ける） */
  onPick: (tag: string) => void;
}

export interface HistoryOptions {
  index: SuggestIndex;
  /** ゴーストテキストを出すか（表示設定） */
  ghostEnabled: () => boolean;
  /** 一覧で Shift+Delete を押した（以後その候補を出さない） */
  onExclude: (text: string) => void;
}

// ---- 過去の入力からの補完 -------------------------------------------------------

/**
 * 予測の候補の一覧と Ctrl+Space の一覧を同じように置く。
 * 左端は打ちかけの語の先頭（anchor）にそろえ、カーソルの行の下（入らなければ上の広い方）に置く。
 * どちらにも収まらなければ、置いた側の高さに縮める（一覧の中をスクロールする）。
 */
function placeSuggest(view: EditorView, dom: HTMLElement, anchor: number, cursor: number) {
  view.requestMeasure({
    read: (v) => {
      // 測る前に本文が短くなっていたら（確定して # の語を消したときなど）、古い位置は使わない
      const len = v.state.doc.length;
      if (dom.hidden || anchor > len || cursor > len) return null;
      return { at: v.coordsAtPos(anchor), cur: v.coordsAtPos(cursor) };
    },
    write: (m) => {
      if (!m) return;
      const { at, cur } = m;
      if (!at || !cur) return;
      dom.style.maxHeight = "";
      const r = dom.getBoundingClientRect();
      dom.style.left = `${Math.max(8, Math.min(at.left - 10, window.innerWidth - r.width - 8))}px`;
      const below = window.innerHeight - cur.bottom - 12;
      const above = cur.top - 12;
      const down = below >= r.height || below >= above;
      if (down) {
        dom.style.top = `${cur.bottom + 4}px`;
        dom.style.bottom = "";
      } else {
        dom.style.top = "";
        dom.style.bottom = `${window.innerHeight - cur.top + 4}px`;
      }
      const room = down ? below : above;
      if (room < r.height) dom.style.maxHeight = `${Math.max(80, room)}px`;
    },
  });
}

/** 一覧の下に出すキーの案内。2 つの一覧で並びをそろえる */
function suggestFoot(enter: string, extra: string[] = []) {
  return h("div", { class: "at-foot" }, ["Tab 確定", enter, ...extra, "Esc 閉じる"].map((t) => h("span", {}, t)));
}

/** ゴーストテキストを出し直す（IME の確定後、設定の変更など） */
const refreshGhost = StateEffect.define<null>();
/** 予測の一覧で選ぶ候補を変える */
const selectPredict = StateEffect.define<number>();

/**
 * 今編集している本文のうち、行 n を空にしたもの（打ちかけの行が自分自身に一致しないように）。
 * 行を詰めずに空行を残すので、前後の行がつながって見えることもない（行頭の予測で前の行の続きを探すため）。
 */
function docWithoutLine(doc: Text, n: number): string {
  const l = doc.line(n);
  return doc.sliceString(0, l.from) + doc.sliceString(l.to);
}

class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: GhostWidget) {
    return other.text === this.text;
  }
  toDOM() {
    return h("span", { class: "cm-ghost", "aria-hidden": "true" }, this.text);
  }
}

interface ShownGhost extends Ghost {
  /** カーソルの位置（行末） */
  at: number;
  lineFrom: number;
  lineBefore: string;
  /** すぐ前の行 */
  prevLine: string;
  /** 予測の候補 */
  cands: Ghost[];
  /** 選んでいる候補（ゴーストテキストに出しているもの） */
  selected: number;
  /** ↑↓ で一覧の候補を選んだか（選ぶまでは Enter は改行のまま） */
  armed: boolean;
}

/**
 * 予測の候補の一覧（VS Code のコード補完のように、カーソルの下に縦に並べる）。
 * 打ちかけの文節の続きを出しているあいだだけ開き、↑↓ で選んで Enter で確定する（Tab は選んでいる候補をすぐ確定）。
 * 行末で改行しようとした Enter で候補が入らないよう、↑↓ で選ぶまでは Enter を奪わない。
 * 空白・句読点の直後（次の文節の予測）はゴーストテキストだけにして、↑↓・Enter を奪わない。
 */
class PredictList {
  dom: HTMLElement;
  open = false;
  constructor(onPick: (i: number) => void, onHover: (i: number) => void) {
    this.dom = h("div", { class: "at-popup suggest-popup predict-list", role: "listbox", "aria-label": "入力の候補", hidden: true });
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    this.dom.addEventListener("click", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (el) onPick(Number(el.dataset.i));
    });
    this.dom.addEventListener("mousemove", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (el && !el.classList.contains("selected")) onHover(Number(el.dataset.i));
    });
    document.body.appendChild(this.dom);
  }
  show(view: EditorView, g: ShownGhost | null) {
    this.open = !!g && !g.afterBreak;
    if (!g || !this.open) {
      this.dom.hidden = true;
      return;
    }
    const typed = g.lineBefore.slice(g.wordFrom);
    const shownTyped = [...typed].length > 16 ? "…" + [...typed].slice(-12).join("") : typed;
    const items = g.cands.map((c, i) =>
      h(
        "div",
        {
          class: "at-item" + (i === g.selected ? " selected" + (g.armed ? " armed" : "") : ""),
          role: "option",
          "aria-selected": String(i === g.selected),
          "data-i": String(i),
          title: c.prefix + typed + c.text,
        },
        [h("span", { class: "at-label" }, [h("span", { class: "pl-typed" }, c.prefix + shownTyped), c.text.trimEnd()])],
      ),
    );
    this.dom.replaceChildren(h("div", { class: "at-list" }, items), suggestFoot(g.armed ? "Enter 確定" : "↑↓ で選んで Enter"));
    this.dom.hidden = false;
    placeSuggest(view, this.dom, g.lineFrom + g.wordFrom, g.at);
  }
  destroy() {
    this.dom.remove();
  }
}

const KIND_LABELS: Record<SuggestKind, string> = { word: "単語", phrase: "言い回し", url: "URL" };
const HIST_TABS: [SuggestKind | null, string][] = [[null, "すべて"], ...HIST_KIND_ORDER.map((k): [SuggestKind, string] => [k, KIND_LABELS[k]])];

/**
 * Ctrl+Space で開く、過去の入力の一覧（部分一致）。
 * 見た目とキー操作は予測の候補の一覧にそろえる（Tab・Enter で確定、打った部分を薄く出す）。種類は ←→ で切り替える。
 * 種類のタブは、種類で絞っているときと、マウスを載せたときだけ出す。
 */
class HistoryPopup {
  active: { from: number; kind: SuggestKind | null } | null = null;
  items: SuggestItem[] = [];
  selected = 0;
  query = "";
  dom: HTMLElement;

  constructor(
    readonly view: EditorView,
    readonly history: HistoryOptions,
  ) {
    this.dom = h("div", { class: "at-popup suggest-popup hist-popup", role: "listbox", "aria-label": "過去の入力", hidden: true });
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    document.body.appendChild(this.dom);
  }

  get open() {
    return this.active !== null;
  }

  show() {
    const state = this.view.state;
    const sel = state.selection.main;
    if (!sel.empty) return false;
    const line = state.doc.lineAt(sel.head);
    this.active = { from: line.from + listQueryFrom(line.text.slice(0, sel.head - line.from)), kind: null };
    this.search();
    return true;
  }

  update(u: ViewUpdate) {
    if (!this.active) return;
    if (u.docChanged) this.active.from = u.changes.mapPos(this.active.from, -1);
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) return;
    if (!u.view.hasFocus) return this.close();
    const sel = u.state.selection.main;
    const line = u.state.doc.lineAt(sel.head);
    if (!sel.empty || sel.head < this.active.from || this.active.from < line.from) return this.close();
    if (![...u.state.doc.sliceString(this.active.from, sel.head)].every(isQueryChar)) return this.close();
    this.search();
  }

  search() {
    const a = this.active!;
    const state = this.view.state;
    const head = state.selection.main.head;
    this.query = state.doc.sliceString(a.from, head);
    this.items = this.history.index.list(this.query, a.kind, docWithoutLine(state.doc, state.doc.lineAt(head).number));
    this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
    this.render();
  }

  close() {
    if (!this.active) return;
    this.active = null;
    this.items = [];
    this.selected = 0;
    this.dom.hidden = true;
  }

  move(d: number) {
    if (!this.items.length) return;
    this.selected = (this.selected + d + this.items.length) % this.items.length;
    this.render();
    revealWithMargin(this.dom.querySelector(".at-item.selected"));
  }

  cycleKind(d: number) {
    if (!this.active) return;
    const i = HIST_TABS.findIndex(([k]) => k === this.active!.kind);
    this.setKind(HIST_TABS[(i + d + HIST_TABS.length) % HIST_TABS.length][0]);
  }

  setKind(kind: SuggestKind | null) {
    if (!this.active) return;
    this.active.kind = kind;
    this.selected = 0;
    this.search();
  }

  accept() {
    const a = this.active;
    const it = this.items[this.selected];
    if (!a || !it) return;
    const text = insertText(it);
    const head = this.view.state.selection.main.head;
    // 一致した検索語（打った語の末尾の何文節か）だけを置き換える
    const from = Math.max(a.from, head - it.query.length);
    this.close();
    this.view.dispatch({
      changes: { from, to: head, insert: text },
      selection: { anchor: from + text.length },
      userEvent: "input.complete",
      scrollIntoView: true,
    });
  }

  exclude() {
    const it = this.items[this.selected];
    if (!it) return;
    this.history.onExclude(it.text);
    this.search();
  }

  render() {
    const a = this.active;
    if (!a) return;
    const tabs = h(
      "div",
      { class: "at-tabs" },
      HIST_TABS.map(([k, label]) =>
        h("button", { class: "at-tab" + (k === a.kind ? " on" : ""), type: "button", tabindex: "-1", onclick: () => this.setKind(k) }, label),
      ),
    );
    const list = h("div", { class: "at-list" }, this.items.map((it, i) => this.renderItem(it, i)));
    this.dom.classList.toggle("all-kinds", a.kind === null);
    if (!this.items.length) list.append(h("div", { class: "at-empty" }, "候補がありません"));
    this.dom.replaceChildren(tabs, list, suggestFoot("Enter 確定", ["←→ 種類", "Shift+Delete 除外"]));
    this.dom.hidden = false;
    placeSuggest(this.view, this.dom, a.from, this.view.state.selection.main.head);
  }

  renderItem(it: SuggestItem, i: number) {
    // 予測の一覧と同じく、確定すると入る文字列を出し、打った部分（検索語と一致したところ）を薄くする
    const text = insertText(it);
    const at = it.match - (it.text.length - text.length);
    const label: (Node | string)[] = [];
    if (it.query && it.match >= 0) {
      const end = at + it.query.length;
      label.push(text.slice(0, at), h("span", { class: "pl-typed" }, text.slice(at, end)), text.slice(end));
    } else {
      label.push(text);
    }
    const children: (Node | string)[] = [];
    children.push(h("span", { class: "at-label" + (it.kind === "phrase" ? "" : " mono") }, label));
    children.push(h("span", { class: "at-detail" }, it.count > 1 ? `${it.count} 回` : ""));
    return h(
      "div",
      {
        class: "at-item" + (i === this.selected ? " selected" : "") + ` k-hist-${it.kind}`,
        role: "option",
        "aria-selected": String(i === this.selected),
        title: it.text,
        onmousemove: () => {
          if (this.selected !== i) {
            this.selected = i;
            this.render();
          }
        },
        onclick: () => {
          this.selected = i;
          this.accept();
        },
      },
      children,
    );
  }

  destroy() {
    this.dom.remove();
  }
}

// ---- # でタグを選ぶ -----------------------------------------------------------

/** 行頭か空白の直後の # （全角の ＃ も）から、カーソルまで。空白と # を含まない */
const TAG_QUERY_RE = /(?:^|\s)([#＃])([^\s#＃]*)$/;
/** 一覧に出すタグの数 */
const TAG_LIMIT = 8;

interface TagItem {
  tag: string;
  /** 新しく作るタグ */
  isNew: boolean;
  count: number;
}

/**
 * 本文で # を打つと、使われているタグを一覧に出す（打った文字で絞る）。選ぶと # からカーソルまでを本文から消し、
 * タグとして断片に付ける（タグは本文の外に持つので、コピーする本文には残さない）。
 * 見た目とキー操作はほかの一覧にそろえる（↑↓ で選んで Tab・Enter で確定、Esc で閉じる）。
 * 「# 見出し」のように # の直後に空白を打つと閉じる。
 */
class TagPopup {
  /** # の位置 */
  active: { from: number } | null = null;
  items: TagItem[] = [];
  selected = 0;
  /** ↑↓ で選んだか。新しいタグは選んでからでないと Enter で確定しない（「PR #42」の行末の Enter で改行できるように） */
  armed = false;
  /** Esc で閉じた # の位置（そこでは開き直さない） */
  dismissedAt: number | null = null;
  dom: HTMLElement;

  constructor(
    readonly view: EditorView,
    readonly opts: TagOptions,
  ) {
    this.dom = h("div", { class: "at-popup suggest-popup tag-popup", role: "listbox", "aria-label": "タグ", hidden: true });
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    document.body.appendChild(this.dom);
  }

  get open() {
    return this.active !== null;
  }

  update(u: ViewUpdate) {
    if (this.dismissedAt !== null && u.docChanged) this.dismissedAt = u.changes.mapPos(this.dismissedAt, -1);
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) return;
    const typed = u.transactions.some((tr) => tr.isUserEvent("input") || tr.isUserEvent("delete"));
    const q = u.view.hasFocus ? this.queryAt(u.state) : null;
    // 開くのは打った・消したときだけ。開いたあとはカーソルが # の語の中にあるあいだ開いておく
    if (!q || q.from === this.dismissedAt || (!this.active && !typed) || (this.active && this.active.from !== q.from && !typed)) return this.close();
    if (this.active?.from !== q.from) this.selected = 0;
    if (typed) this.armed = false;
    this.active = { from: q.from };
    this.search(q.query);
  }

  /** カーソルの前の「#語」。カーソルの後ろが語の続きなら出さない */
  queryAt(state: EditorState): { from: number; query: string } | null {
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const line = state.doc.lineAt(sel.head);
    const after = state.doc.sliceString(sel.head, Math.min(line.to, sel.head + 1));
    if (after && !/\s/.test(after)) return null;
    const m = TAG_QUERY_RE.exec(line.text.slice(0, sel.head - line.from));
    if (!m) return null;
    return { from: sel.head - m[2].length - 1, query: m[2] };
  }

  search(query: string) {
    const q = query.toLowerCase();
    const have = new Set(this.opts.current());
    const all = this.opts.all().filter((t) => !have.has(t.tag));
    const hits = all
      .map((t) => ({ ...t, at: t.tag.toLowerCase().indexOf(q) }))
      .filter((t) => t.at >= 0)
      // 先頭で一致したものを上に。同じなら多い順（all の順）のまま
      .sort((a, b) => Number(a.at > 0) - Number(b.at > 0));
    this.items = hits.slice(0, TAG_LIMIT).map((t) => ({ tag: t.tag, isNew: false, count: t.count }));
    const exists = query && (this.opts.all().some((t) => t.tag.toLowerCase() === q) || have.has(query));
    if (query && !exists) this.items.push({ tag: query, isNew: true, count: 0 });
    this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
    this.render(query);
  }

  close() {
    if (!this.active) return;
    this.active = null;
    this.items = [];
    this.selected = 0;
    this.armed = false;
    this.dom.hidden = true;
  }

  /** Enter で確定するか（新しいタグは ↑↓ で選んだあとだけ） */
  get enterAccepts() {
    const it = this.items[this.selected];
    return !!it && (!it.isNew || this.armed);
  }

  dismiss() {
    if (this.active) this.dismissedAt = this.active.from;
    this.close();
  }

  move(d: number) {
    if (!this.items.length) return;
    this.selected = (this.selected + d + this.items.length) % this.items.length;
    this.armed = true;
    this.search(this.queryAt(this.view.state)?.query ?? "");
    revealWithMargin(this.dom.querySelector(".at-item.selected"));
  }

  accept() {
    const a = this.active;
    const it = this.items[this.selected];
    if (!a || !it) return false;
    const state = this.view.state;
    const head = state.selection.main.head;
    // 「…して #あとで」のように前に空白があり、後ろが行末か空白なら、前の空白も一緒に消す
    let from = a.from;
    const line = state.doc.lineAt(from);
    const after = state.doc.sliceString(head, Math.min(line.to, head + 1));
    if (from > line.from && state.doc.sliceString(from - 1, from) === " " && (!after || after === " ")) from--;
    this.close();
    // 文字の入力ではないので、過去の入力からの予測は出さない
    this.view.dispatch({ changes: { from, to: head }, selection: { anchor: from }, scrollIntoView: true });
    this.opts.onPick(it.tag);
    return true;
  }

  render(query: string) {
    const a = this.active;
    if (!a) return;
    const list = h(
      "div",
      { class: "at-list" },
      this.items.map((it, i) => {
        const at = it.tag.toLowerCase().indexOf(query.toLowerCase());
        const label = it.isNew
          ? [h("span", { class: "pl-typed" }, "新しいタグ "), `#${it.tag}`]
          : query && at >= 0
            ? ["#", it.tag.slice(0, at), h("span", { class: "pl-typed" }, it.tag.slice(at, at + query.length)), it.tag.slice(at + query.length)]
            : [`#${it.tag}`];
        return h(
          "div",
          {
            class: "at-item" + (i === this.selected ? " selected" : "") + (it.isNew ? " tag-new" : ""),
            role: "option",
            "aria-selected": String(i === this.selected),
            onmousemove: () => {
              if (this.selected !== i) {
                this.selected = i;
                this.render(query);
              }
            },
            onclick: () => {
              this.selected = i;
              this.accept();
            },
          },
          [h("span", { class: "at-label" }, label), h("span", { class: "at-detail" }, it.isNew ? "" : `${it.count} 件`)],
        );
      }),
    );
    if (!this.items.length) list.append(h("div", { class: "at-empty" }, "付けられるタグはありません（続けて名前を打つと新しいタグになります）"));
    this.dom.replaceChildren(list, suggestFoot(this.enterAccepts ? "Enter 確定" : "↑↓ で選んで Enter"));
    this.dom.hidden = false;
    placeSuggest(this.view, this.dom, a.from, this.view.state.selection.main.head);
  }

  destroy() {
    this.dom.remove();
  }
}

// ---- / でスキル名を補完する -------------------------------------------------------

/** 行頭・空白・日本語・開き括弧の直後の / から、カーソルまで（`src/`、`A/B` のように英数字や記号の後ろの / では出さない） */
const SKILL_QUERY_RE = /(?:^|[^\x21-\x7e]|[(\[{])\/([\w:.-]*)$/;
/** 一覧に出すスキル名の数 */
const SKILL_LIMIT = 8;

/**
 * 行頭・空白・日本語の直後で / を打つと、過去の断片に出てくるスキル名（`/code-review` など）を一覧に出す。
 * 続けて打った文字で、名前の部分一致で絞り込む（`/rev` で `/code-review` も出る）。
 * 見た目とキー操作は予測の候補の一覧にそろえる（↑↓ で選ぶ、Tab で確定、↑↓ で選んだあとは Enter でも確定、Esc で閉じる）。
 * スキル名を打ち終えて Enter で改行したいことがあるので、↑↓ で選ぶまでは Enter を奪わない。
 * 候補がなければ一覧を出さない（パスの / などで邪魔をしない）。
 */
class SkillPopup {
  /** / の位置 */
  active: { from: number } | null = null;
  items: SkillItem[] = [];
  selected = 0;
  /** ↑↓ で選んだか（選ぶまでは Enter は改行のまま） */
  armed = false;
  /** Esc で閉じた / の位置（そこでは開き直さない） */
  dismissedAt: number | null = null;
  query = "";
  dom: HTMLElement;

  constructor(
    readonly view: EditorView,
    readonly history: HistoryOptions,
    readonly blocked: () => boolean,
  ) {
    this.dom = h("div", { class: "at-popup suggest-popup skill-popup", role: "listbox", "aria-label": "スキル名", hidden: true });
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    document.body.appendChild(this.dom);
  }

  /** 候補を出しているか（候補がなければキーを奪わない） */
  get open() {
    return this.active !== null && this.items.length > 0;
  }

  update(u: ViewUpdate) {
    if (this.dismissedAt !== null && u.docChanged) this.dismissedAt = u.changes.mapPos(this.dismissedAt, -1);
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) return;
    // 候補を確定した直後は開き直さない（続けて打てば、また絞り込む）
    if (u.transactions.some((tr) => tr.isUserEvent("input.complete"))) return this.close();
    const typed = u.transactions.some((tr) => tr.isUserEvent("input") || tr.isUserEvent("delete"));
    const q = u.view.hasFocus && !u.view.composing && !this.blocked() ? this.queryAt(u.state) : null;
    // 開くのは打った・消したときだけ。開いたあとはカーソルが / の語の中にあるあいだ開いておく
    if (!q || q.from === this.dismissedAt || (!this.active && !typed) || (this.active && this.active.from !== q.from && !typed)) return this.close();
    if (this.active?.from !== q.from) this.selected = 0;
    if (typed) this.armed = false;
    this.active = { from: q.from };
    this.search(q.query);
  }

  /** カーソルの前の「/語」。カーソルの後ろが語の続きなら出さない */
  queryAt(state: EditorState): { from: number; query: string } | null {
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const line = state.doc.lineAt(sel.head);
    const after = state.doc.sliceString(sel.head, Math.min(line.to, sel.head + 1));
    if (after && !/\s/.test(after)) return null;
    const m = SKILL_QUERY_RE.exec(line.text.slice(0, sel.head - line.from));
    if (!m) return null;
    return { from: sel.head - m[1].length - 1, query: m[1] };
  }

  search(query: string) {
    const state = this.view.state;
    this.query = query;
    this.items = this.history.index.skills(query, docWithoutLine(state.doc, state.doc.lineAt(state.selection.main.head).number), SKILL_LIMIT);
    this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
    this.render();
  }

  close() {
    if (!this.active) return;
    this.active = null;
    this.items = [];
    this.selected = 0;
    this.armed = false;
    this.dom.hidden = true;
  }

  dismiss() {
    if (this.active) this.dismissedAt = this.active.from;
    this.close();
  }

  move(d: number) {
    if (!this.items.length) return;
    // 予測の一覧と同じく、最初の ↓ は 2 番目へ（1 番目は Tab で確定できる）。↑ は一番下へ
    const next = this.armed || d < 0 ? this.selected + d : this.selected + 1;
    this.selected = (next + this.items.length) % this.items.length;
    this.armed = true;
    this.render();
    revealWithMargin(this.dom.querySelector(".at-item.selected"));
  }

  accept() {
    const a = this.active;
    const it = this.items[this.selected];
    if (!a || !it) return false;
    const head = this.view.state.selection.main.head;
    this.close();
    // 文字の入力として扱い、確定したあとに過去の入力から続き（スキル名の後ろに打っていたもの）を予測する
    this.view.dispatch({
      changes: { from: a.from, to: head, insert: it.text },
      selection: { anchor: a.from + it.text.length },
      userEvent: "input.complete",
      scrollIntoView: true,
    });
    return true;
  }

  exclude() {
    const it = this.items[this.selected];
    if (!it) return;
    this.history.onExclude(it.text);
    this.search(this.query);
  }

  render() {
    const a = this.active;
    if (!a || !this.items.length) {
      this.dom.hidden = true;
      return;
    }
    const n = this.query.length;
    const list = h(
      "div",
      { class: "at-list" },
      this.items.map((it, i) => {
        // 打った部分（名前の中で一致したところ）を薄くする
        const at = it.match + 1;
        const label = it.match >= 0 && n ? [it.text.slice(0, at), h("span", { class: "pl-typed" }, it.text.slice(at, at + n)), it.text.slice(at + n)] : [it.text];
        return h(
          "div",
          {
            class: "at-item" + (i === this.selected ? " selected" + (this.armed ? " armed" : "") : ""),
            role: "option",
            "aria-selected": String(i === this.selected),
            title: it.text,
            onmousemove: () => {
              if (this.selected !== i) {
                this.selected = i;
                this.armed = true;
                this.render();
              }
            },
            onclick: () => {
              this.selected = i;
              this.accept();
            },
          },
          [h("span", { class: "at-label mono" }, label), h("span", { class: "at-detail" }, it.count > 1 ? `${it.count} 回` : "")],
        );
      }),
    );
    this.dom.replaceChildren(list, suggestFoot(this.armed ? "Enter 確定" : "↑↓ で選んで Enter", ["Shift+Delete 除外"]));
    this.dom.hidden = false;
    placeSuggest(this.view, this.dom, a.from, this.view.state.selection.main.head);
  }

  destroy() {
    this.dom.remove();
  }
}

export interface DraftEditor {
  view: EditorView;
  setDoc(text: string): void;
  getDoc(): string;
  getSelection(): string;
  focus(): void;
  popupOpen(): boolean;
  closePopup(): void;
  /** ゴーストテキストを出し直す（候補や設定が変わったとき） */
  refreshGhost(): void;
  /** 長い行を折り返すかを切り替える */
  setWrap(on: boolean): void;
}

export function createEditor(parent: HTMLElement, opts: EditorOptions): DraftEditor {
  // ---- 過去の入力からの補完 ----
  let histRef: HistoryPopup | null = null;
  let ghostRef: { ghost: ShownGhost | null; list: PredictList; dismiss(): void } | null = null;
  const predictOpen = () => !!ghostRef?.list.open && !!ghostRef.ghost;
  /** ゴーストテキストが出ているか（区切りの直後の予測は一覧を開かずゴーストテキストだけを出す） */
  const ghostShown = () => !!ghostRef?.ghost;
  const hist = opts.history;
  let tagRef: TagPopup | null = null;
  const tagOpen = () => !!tagRef?.open;
  let skillRef: SkillPopup | null = null;
  const skillOpen = () => !!skillRef?.open;
  const tagPopup = ViewPlugin.define((view) => {
    tagRef = opts.tags ? new TagPopup(view, opts.tags) : null;
    return {
      update: (u: ViewUpdate) => tagRef?.update(u),
      destroy: () => {
        tagRef?.destroy();
        tagRef = null;
      },
    };
  });
  // # のタグの一覧や Ctrl+Space の一覧を開いているあいだは出さない
  const skillPopup = ViewPlugin.define((view) => {
    skillRef = hist ? new SkillPopup(view, hist, () => tagOpen() || !!histRef?.open) : null;
    return {
      update: (u: ViewUpdate) => skillRef?.update(u),
      destroy: () => {
        skillRef?.destroy();
        skillRef = null;
      },
    };
  });
  const histPopup = ViewPlugin.define((view) => {
    histRef = hist ? new HistoryPopup(view, hist) : null;
    return { update: (u: ViewUpdate) => histRef?.update(u), destroy: () => histRef?.destroy() };
  });
  const requestGhost = (view: EditorView) => setTimeout(() => view.dispatch({ effects: refreshGhost.of(null) }));
  const ghostPlugin = ViewPlugin.fromClass(
    class {
      ghost: ShownGhost | null = null;
      decorations: DecorationSet = Decoration.none;
      onComposed: () => void;
      list: PredictList;
      /** Esc で閉じた行（その行と前の行の文字列が変わるまで出さない。行頭の予測は前の行で決まるため） */
      dismissed: { lineFrom: number; text: string; prev: string } | null = null;
      /** 直前の操作が文字の入力・削除か（カーソルを動かしただけでは予測を出さない） */
      typing = false;
      constructor(readonly view: EditorView) {
        ghostRef = this;
        // IME で確定したときは文書が変わらないことがあるので、確定のあとに出し直す
        this.onComposed = () => requestGhost(view);
        view.contentDOM.addEventListener("compositionend", this.onComposed);
        this.list = new PredictList(
          (i) => acceptGhost(view, true, i),
          (i) => view.dispatch({ effects: selectPredict.of(i) }),
        );
        this.compute();
      }
      update(u: ViewUpdate) {
        const sel = u.transactions.flatMap((tr) => tr.effects.filter((e) => e.is(selectPredict))).at(-1);
        // 打った・消したときだけ予測を出す。カーソルの移動、元に戻す、断片の切り替えでは出さない
        if (u.transactions.some((tr) => tr.isUserEvent("input") || tr.isUserEvent("delete"))) this.typing = true;
        else if (u.docChanged || u.selectionSet) this.typing = false;
        if (u.docChanged || u.selectionSet || u.focusChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshGhost))))
          this.compute();
        else if (sel && this.ghost) this.select(sel.value);
        else if (u.geometryChanged || u.viewportChanged) this.list.show(this.view, this.ghost);
      }
      compute() {
        this.ghost = this.find();
        this.render();
      }
      select(i: number) {
        const g = this.ghost!;
        const n = g.cands.length;
        g.selected = ((i % n) + n) % n;
        g.armed = true;
        Object.assign(g, g.cands[g.selected]);
        this.render();
      }
      render() {
        this.decorations = this.ghost
          ? Decoration.set([Decoration.widget({ widget: new GhostWidget(this.ghost.text), side: 1 }).range(this.ghost.at)])
          : Decoration.none;
        this.list.show(this.view, this.ghost);
        if (this.list.open) revealWithMargin(this.list.dom.querySelector(".at-item.selected"));
      }
      dismiss() {
        const g = this.ghost;
        if (g) this.dismissed = { lineFrom: g.lineFrom, text: g.lineBefore, prev: g.prevLine };
        this.view.dispatch({ effects: refreshGhost.of(null) });
      }
      find(): ShownGhost | null {
        const view = this.view;
        if (!hist || !hist.ghostEnabled() || !this.typing || !view.hasFocus || view.composing || histRef?.open || tagRef?.open || skillOpen()) return null;
        const sel = view.state.selection.main;
        if (!sel.empty) return null;
        const line = view.state.doc.lineAt(sel.head);
        // 行の途中では出さない
        if (sel.head !== line.to) return null;
        // 行頭では前の行の続きを出す（前の行の終わりは、打ちかけの行でも前の文節として見る）
        const prevLine = line.number > 1 ? view.state.doc.line(line.number - 1).text : "";
        const d = this.dismissed;
        if (d?.lineFrom === line.from && d.text === line.text && d.prev === prevLine) return null;
        this.dismissed = null;
        const cands = hist.index.predict(line.text, docWithoutLine(view.state.doc, line.number), PREDICT_LIMIT, prevLine);
        return cands.length
          ? { ...cands[0], cands, selected: 0, armed: false, at: sel.head, lineFrom: line.from, lineBefore: line.text, prevLine }
          : null;
      }
      destroy() {
        this.view.contentDOM.removeEventListener("compositionend", this.onComposed);
        this.list.destroy();
        if (ghostRef === this) ghostRef = null;
      }
    },
    { decorations: (v) => v.decorations },
  );
  /** 予測の候補（i 番目、既定は選んでいるもの）を確定する。all でなければ次の 1 文節だけ */
  const acceptGhost = (view: EditorView, all: boolean, i?: number) => {
    const shown = ghostRef?.ghost;
    if (!shown) return false;
    const c = shown.cands[i ?? shown.selected];
    if (!c) return false;
    const g = { ...shown, ...c };
    const ins = g.text.slice(0, all ? g.text.length : nextWordLength(g.lineBefore, g.text));
    const changes = [];
    if (g.prefix) changes.push({ from: g.lineFrom + g.wordFrom, insert: g.prefix });
    changes.push({ from: g.at, insert: ins });
    view.dispatch({
      changes,
      selection: { anchor: g.at + g.prefix.length + ins.length },
      userEvent: "input.complete",
      scrollIntoView: true,
    });
    return true;
  };
  const movePredict = (view: EditorView, d: number) => {
    const g = ghostRef?.ghost;
    if (!predictOpen() || !g) return false;
    // 最初の ↓ は 2 番目へ（1 番目は Tab で確定できる）。↑ は一番下へ
    view.dispatch({ effects: selectPredict.of(g.armed || d < 0 ? g.selected + d : g.selected + 1) });
    return true;
  };
  const histOpen = () => !!histRef?.open;
  /** Ctrl+Space：過去の入力の一覧を開く */
  const openCompletion = (view: EditorView) => {
    if (!histRef?.show()) return false;
    view.dispatch({ effects: refreshGhost.of(null) });
    return true;
  };
  const closeHistory = (view: EditorView) => {
    histRef?.close();
    view.dispatch({ effects: refreshGhost.of(null) });
  };
  // 2 つの一覧のキー操作。開いているのは 1 つだけで、Ctrl+Space の一覧、予測の一覧の順に見る
  const completionKeys = Prec.highest(
    keymap.of([
      { key: "ArrowDown", run: (v) => (histOpen() ? (histRef!.move(1), true) : movePredict(v, 1)) },
      { key: "ArrowUp", run: (v) => (histOpen() ? (histRef!.move(-1), true) : movePredict(v, -1)) },
      {
        key: "Enter",
        run: (v) => (histOpen() ? !!histRef!.items.length && (histRef!.accept(), true) : predictOpen() && !!ghostRef!.ghost?.armed && acceptGhost(v, true)),
      },
      // Tab はどちらの一覧でも選んでいる候補を確定する（候補がなければ何もしない）
      { key: "Tab", run: (v) => (histOpen() ? (histRef!.items.length && histRef!.accept(), true) : acceptGhost(v, true)) },
      // 種類は ←→ で切り替える
      { key: "ArrowRight", run: () => (histOpen() ? (histRef!.cycleKind(1), true) : false) },
      { key: "ArrowLeft", run: () => (histOpen() ? (histRef!.cycleKind(-1), true) : false) },
      { key: "Shift-Delete", run: () => (histOpen() ? (histRef!.exclude(), true) : false) },
      { key: "Ctrl-ArrowRight", mac: "Alt-ArrowRight", run: (v) => acceptGhost(v, false) },
      // Ctrl+Space は IME の切り替えに使っている環境があるので Ctrl+J でも開く
      { key: "Ctrl-Space", run: openCompletion },
      { key: "Ctrl-j", run: openCompletion },
      // 一覧を開かずゴーストテキストだけを出しているときも、Esc はそれを消すだけにする
      { key: "Escape", run: (v) => (histOpen() ? (closeHistory(v), true) : ghostShown() ? (ghostRef!.dismiss(), true) : false) },
    ]),
  );
  // # のタグの一覧が開いているときは、ほかの一覧より先にキーを受ける
  const tagKeys = Prec.highest(
    keymap.of([
      { key: "ArrowDown", run: () => (tagOpen() ? (tagRef!.move(1), true) : false) },
      { key: "ArrowUp", run: () => (tagOpen() ? (tagRef!.move(-1), true) : false) },
      { key: "Enter", run: () => tagOpen() && tagRef!.enterAccepts && tagRef!.accept() },
      { key: "Tab", run: () => (tagOpen() ? (tagRef!.accept(), true) : false) },
      { key: "Escape", run: () => (tagOpen() ? (tagRef!.dismiss(), true) : false) },
      // Ctrl+Space の一覧とは同時に出さない
      { key: "Ctrl-Space", run: () => tagOpen() },
      { key: "Ctrl-j", run: () => tagOpen() },
    ]),
  );
  // / のスキル名の一覧が開いているときも、ほかの一覧より先にキーを受ける
  const skillKeys = Prec.highest(
    keymap.of([
      { key: "ArrowDown", run: () => (skillOpen() ? (skillRef!.move(1), true) : false) },
      { key: "ArrowUp", run: () => (skillOpen() ? (skillRef!.move(-1), true) : false) },
      { key: "Enter", run: () => skillOpen() && skillRef!.armed && skillRef!.accept() },
      { key: "Tab", run: () => (skillOpen() ? (skillRef!.accept(), true) : false) },
      { key: "Escape", run: () => (skillOpen() ? (skillRef!.dismiss(), true) : false) },
      { key: "Shift-Delete", run: () => (skillOpen() ? (skillRef!.exclude(), true) : false) },
      // Ctrl+Space の一覧とは同時に出さない
      { key: "Ctrl-Space", run: () => skillOpen() },
      { key: "Ctrl-j", run: () => skillOpen() },
    ]),
  );
  // 折り返しは断片を切り替えても（setDoc で状態を作り直しても）引き継ぐ
  const wrapping = new Compartment();
  let wrap = opts.wrap ?? true;
  const wrapExt = () => (wrap ? EditorView.lineWrapping : []);
  const extensions = () => [
    history(),
    tagKeys,
    skillKeys,
    completionKeys,
    keymap.of([...defaultKeymap.filter((b) => b.key !== "Mod-Enter"), ...historyKeymap]),
    wrapping.of(wrapExt()),
    placeholder("1 行目がタイトルになります。画像は貼り付けかドロップで添付できます"),
    titleLine,
    ...(opts.overlay ? [overlayMargin(opts.overlay)] : []),
    tagPopup,
    skillPopup,
    histPopup,
    ghostPlugin,
    EditorView.updateListener.of((u) => {
      if (u.docChanged) opts.onChange(u.state.doc.toString());
    }),
    EditorView.contentAttributes.of({ "aria-label": "プロンプト本文" }),
  ];
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: "", extensions: extensions() }),
    dispatchTransactions: (trs, view) => view.update(withCursorMargin(trs, view)),
  });
  return {
    view,
    setDoc(text) {
      view.setState(EditorState.create({ doc: text, extensions: extensions(), selection: { anchor: text.length } }));
    },
    getDoc: () => view.state.doc.toString(),
    getSelection() {
      const s = view.state.selection.main;
      return view.state.doc.sliceString(s.from, s.to);
    },
    focus: () => view.focus(),
    popupOpen: () => tagOpen() || skillOpen() || histOpen() || ghostShown(),
    closePopup: () => {
      tagRef?.close();
      skillRef?.close();
      histRef?.close();
      if (ghostShown()) ghostRef!.dismiss();
    },
    refreshGhost: () => view.dispatch({ effects: refreshGhost.of(null) }),
    setWrap(on) {
      if (on === wrap) return;
      wrap = on;
      // カーソルの位置が見えたままになるようにする
      view.dispatch({ effects: [wrapping.reconfigure(wrapExt()), EditorView.scrollIntoView(view.state.selection.main.head)] });
    },
  };
}
