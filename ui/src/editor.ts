// CodeMirror 6 のエディタ。過去の入力（断片の本文）から、文節単位の予測（ゴーストテキストと候補の一覧、↑↓・Enter・Tab）と
// 一覧（Ctrl+Space）で補完する。2 つの一覧は同時には出さず、見た目とキー操作（↑↓ で選ぶ、Tab・Enter で確定、Esc で閉じる）をそろえる。

import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, type Text, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { type Ghost, KIND_ORDER as HIST_KIND_ORDER, PREDICT_LIMIT, type SuggestIndex, type SuggestItem, type SuggestKind, insertText, isQueryChar, listQueryFrom, nextWordLength } from "./suggest";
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
    read: (v) => ({ at: v.coordsAtPos(anchor), cur: v.coordsAtPos(cursor) }),
    write: ({ at, cur }) => {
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
        if (!hist || !hist.ghostEnabled() || !this.typing || !view.hasFocus || view.composing || histRef?.open) return null;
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
      // 一覧を開かずゴーストテキストだけを出しているときも、Esc はそれを消すだけにする（小窓は隠さない）
      { key: "Escape", run: (v) => (histOpen() ? (closeHistory(v), true) : ghostShown() ? (ghostRef!.dismiss(), true) : false) },
    ]),
  );
  // 折り返しは断片を切り替えても（setDoc で状態を作り直しても）引き継ぐ
  const wrapping = new Compartment();
  let wrap = opts.wrap ?? true;
  const wrapExt = () => (wrap ? EditorView.lineWrapping : []);
  const extensions = () => [
    history(),
    completionKeys,
    keymap.of([...defaultKeymap.filter((b) => b.key !== "Mod-Enter"), ...historyKeymap]),
    wrapping.of(wrapExt()),
    placeholder("1 行目がタイトルになります。画像は貼り付けかドロップで添付できます"),
    titleLine,
    ...(opts.overlay ? [overlayMargin(opts.overlay)] : []),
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
    popupOpen: () => histOpen() || ghostShown(),
    closePopup: () => {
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
