import "./style.css";
import { type Backend, type Fragment, createBackend, inTauri } from "./api";
import { type DraftEditor, createEditor } from "./editor";
import { archiveSvg, copySvg, h, revealWithMargin, timeEl, unarchiveSvg } from "./dom";
import {
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_EDITOR_LINE_HEIGHT,
  type DisplaySettings,
  EDITOR_FONTS,
  EDITOR_FONT_SIZES,
  EDITOR_LINE_HEIGHTS,
  applyDisplay,
  normalizeDisplay,
} from "./fonts";
import { SuggestIndex } from "./suggest";
import { bytesToBase64, imageProblem, pastedImages } from "./image";

// ---- 状態 -------------------------------------------------------------------

interface UiState {
  /** すべての断片（作業中もアーカイブも） */
  fragments: Fragment[];
  currentId: string | null;
  /** 横の一覧に出す側 */
  filter: "active" | "archived";
  listHidden: boolean;
  menuOpen: boolean;
}

let backend: Backend;
let editor: DraftEditor;
const ui: UiState = {
  fragments: [],
  currentId: null,
  filter: "active",
  listHidden: false,
  menuOpen: false,
};

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const current = () => ui.fragments.find((f) => f.id === ui.currentId) ?? null;
const dialogOpen = () => document.querySelector("dialog[open]") !== null;

// ---- 過去の入力からの補完 -------------------------------------------------------

// 画面の設定のキー
const GHOST_SETTING = "suggest_ghost";
const WRAP_SETTING = "editor_wrap";
const EXCLUDES_SETTING = "suggest_excludes";

const suggest = new SuggestIndex();
let ghostOn = true;
/** 長い行を折り返すか（ヘッダーのボタンと Alt+Z で切り替える） */
let wrapOn = true;

/** 補完の出所を今の断片に合わせる（アーカイブしたものも含む。本文が変わったものだけ作り直す） */
function syncSuggest() {
  const keys = new Set<string>();
  for (const f of ui.fragments) {
    // 今編集している断片は、エディタが打ちかけの行を除いて渡す
    if (f.id === ui.currentId) continue;
    const key = `f:${f.id}`;
    keys.add(key);
    suggest.setSource(key, f.body, { time: f.updatedAt });
  }
  suggest.retain(keys);
  warmSuggest();
}

let warming = false;
/** まだ文節に分けていない出所を、手が空いたときに少しずつ分けておく（打鍵のたびに分けずに済むように） */
function warmSuggest() {
  if (warming) return;
  warming = true;
  const idle: (cb: () => void) => void =
    typeof requestIdleCallback === "function" ? (cb) => requestIdleCallback(cb, { timeout: 500 }) : (cb) => setTimeout(cb, 50);
  const step = () => {
    if (suggest.warm(performance.now() + 8)) warming = false;
    else idle(step);
  };
  idle(step);
}

async function loadSuggestSettings() {
  const get = (key: string) => backend.getUiSetting(key).catch(() => null);
  const [ghost, excludes] = await Promise.all([get(GHOST_SETTING), get(EXCLUDES_SETTING)]);
  ghostOn = ghost !== "off";
  try {
    const list = JSON.parse(excludes ?? "[]");
    if (Array.isArray(list)) for (const e of list) if (typeof e === "string") suggest.excludes.add(e);
  } catch {}
}

async function excludeSuggestion(text: string) {
  suggest.excludes.add(text);
  editor.refreshGhost();
  if (await guard(backend.setUiSetting(EXCLUDES_SETTING, JSON.stringify([...suggest.excludes])).then(() => true))) {
    toast("候補から除外しました");
  }
}

function upsert(f: Fragment) {
  const i = ui.fragments.findIndex((x) => x.id === f.id);
  if (i >= 0) ui.fragments[i] = f;
  else ui.fragments.unshift(f);
}

// ---- 通知 -------------------------------------------------------------------

function toast(msg: string, kind: "info" | "error" = "info") {
  const el = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, msg);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), kind === "error" ? 6000 : 2500);
}

async function guard<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    toast(String(e), "error");
    return undefined;
  }
}

// ---- 保存 -------------------------------------------------------------------

let saveTimer: number | undefined;
let pendingSave: { id: string; body: string } | null = null;

function scheduleSave(body: string) {
  const f = current();
  if (!f) return;
  f.body = body;
  pendingSave = { id: f.id, body };
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flushSave, 300);
}

async function flushSave() {
  clearTimeout(saveTimer);
  const p = pendingSave;
  pendingSave = null;
  if (!p) return;
  const f = await guard(backend.updateBody(p.id, p.body));
  if (f) {
    // 保存中に打った文字を上書きしないよう本文は手元のものを残す
    const local = ui.fragments.find((x) => x.id === f.id);
    upsert({ ...f, body: local?.body ?? f.body });
    renderNav();
  }
}

// ---- 断片の操作 ---------------------------------------------------------------

/** 本文が空で画像もない（一覧から消し、新しい断片の代わりに使い回す） */
function isEmpty(f: Fragment) {
  return !f.body.trim() && !f.attachments.length;
}

async function selectFragment(id: string | null, focus = true) {
  await flushSave();
  const prev = current();
  if (prev && prev.id !== id && isEmpty(prev)) {
    ui.fragments = ui.fragments.filter((f) => f.id !== prev.id);
    guard(backend.deleteFragment(prev.id));
  }
  ui.currentId = id;
  editor.setDoc(current()?.body ?? "");
  render();
  if (focus) editor.focus();
}

async function newFragment(body = "", open = true) {
  const existing = current();
  if (open && !body && existing && isEmpty(existing)) {
    editor.focus();
    return;
  }
  const f = await guard(backend.createFragment(body));
  if (!f) return;
  upsert(f);
  if (open) {
    ui.filter = "active";
    await selectFragment(f.id);
  } else {
    renderNav();
    toast(`「${f.displayTitle}」を断片にしました`);
  }
}

function nextActive(excludeId: string): Fragment | null {
  return ui.fragments.filter((f) => f.status === "active" && f.id !== excludeId).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

async function archive(id: string) {
  await flushSave();
  const before = ui.fragments.find((f) => f.id === id);
  if (before && isEmpty(before)) {
    toast("本文が空です", "error");
    return;
  }
  const f = await guard(backend.setStatus(id, "archived"));
  if (!f) return;
  upsert(f);
  if (ui.currentId === id && ui.filter === "active") {
    const n = nextActive(id);
    if (n) await selectFragment(n.id, false);
    else await newFragment();
  }
  render();
  toast(`「${f.displayTitle}」をアーカイブしました`);
}

/** stay: 一覧のアーカイブ表示から戻すときは表示を切り替えない */
async function unarchive(id: string, stay = false) {
  const f = await guard(backend.setStatus(id, "active"));
  if (f) upsert(f);
  if (!stay) ui.filter = "active";
  render();
}

/** 本文をクリップボードにコピーする。アーカイブはしない */
async function copyBody(id = ui.currentId) {
  if (!id) return;
  await flushSave();
  const f = ui.fragments.find((x) => x.id === id);
  if (!f) return;
  if (!f.body.trim()) {
    toast(f.attachments.length ? "本文が空です。画像はサムネイルのコピーから貼り付けてください" : "本文が空です", "error");
    return;
  }
  if ((await guard(backend.copyFragment(id).then(() => true))) !== true) return;
  toast(f.attachments.length ? `コピーしました（画像 ${f.attachments.length} 枚はサムネイルから 1 枚ずつコピーできます）` : "コピーしました");
}

async function selectionToFragment() {
  const text = editor.getSelection();
  if (!text.trim()) {
    toast("選択範囲がありません");
    return;
  }
  await newFragment(text, false);
}

async function loadFragments(focus = true) {
  ui.fragments = (await guard(backend.listFragments())) ?? [];
  const keep = ui.fragments.find((f) => f.id === ui.currentId && f.status === "active");
  const first = keep ?? ui.fragments.filter((f) => f.status === "active").sort((a, b) => b.updatedAt - a.updatedAt)[0];
  ui.filter = "active";
  if (first) await selectFragment(first.id, focus);
  else await newFragment();
}

// ---- 描画：ヘッダー -----------------------------------------------------------

function renderHeader() {
  $("#list-toggle").setAttribute("aria-pressed", String(!ui.listHidden));
  const f = current();
  const arch = $("#archive-button");
  const archived = f?.status === "archived";
  arch.hidden = !f;
  arch.replaceChildren(archived ? unarchiveSvg(16) : archiveSvg(16));
  arch.setAttribute("aria-label", archived ? "作業中に戻す" : "アーカイブ");
  arch.title = archived ? "作業中に戻す" : "アーカイブ";
  $("#wrap-button").setAttribute("aria-pressed", String(wrapOn));
  renderMenu();
}

function renderMenu() {
  $("#app-menu").hidden = !ui.menuOpen;
  $("#menu-button").setAttribute("aria-expanded", String(ui.menuOpen));
}

function closeMenu() {
  ui.menuOpen = false;
  renderMenu();
}

// ---- 描画：一覧 ---------------------------------------------------------------

/** 1行で詰めて表示できる短い断片か */
function isShort(f: Fragment) {
  const text = f.body.trim();
  return !text.includes("\n") && text.length <= 48;
}

/** タイトル（1行目）より後ろの本文を1行に詰めたもの。1行しかなければ本文全体 */
function previewText(f: Fragment) {
  const lines = f.body.trim().split("\n");
  const rest = lines.slice(1).join(" ").replace(/\s+/g, " ").trim();
  return rest || lines[0].replace(/\s+/g, " ").trim();
}

function rowContent(f: Fragment) {
  const images = f.attachments.length ? ` · 画像 ${f.attachments.length} 枚` : "";
  // 短い断片は本文がタイトルに収まるので、2段目は日時だけにする
  const tail = isShort(f) ? "" : ` · ${previewText(f)}`;
  return [h("span", { class: "row-title" }, f.displayTitle), h("span", { class: "row-preview" }, [timeEl(f.updatedAt), `${images}${tail}`])];
}

function renderNav() {
  const nav = $("#nav");
  nav.hidden = ui.listHidden;
  document.body.classList.toggle("list-hidden", ui.listHidden);
  const byNew = (a: Fragment, b: Fragment) => b.updatedAt - a.updatedAt;
  // 空の断片（新しく作って何も書いていないもの）は一覧に出さない
  const shown = ui.fragments.filter((f) => !isEmpty(f) || f.id === ui.currentId);
  const active = shown.filter((f) => f.status === "active").sort(byNew);
  const archived = shown.filter((f) => f.status === "archived").sort(byNew);

  const head = h("div", { class: "nav-head" }, [
    h("button", { class: "nav-search", type: "button", onclick: () => openSwitcher() }, [h("span", {}, "検索"), h("kbd", {}, "Ctrl+P")]),
    h("button", { class: "icon-button", type: "button", "aria-label": "新しい断片（Ctrl+N）", title: "新しい断片（Ctrl+N）", onclick: () => newFragment() }, "＋"),
  ]);

  // 行の右端にホバー（またはフォーカス）したときだけ出す操作
  const action = (f: Fragment, label: string, svg: SVGSVGElement, onclick: () => void) =>
    h("button", { class: "row-action", type: "button", "aria-label": `${label}：${f.displayTitle}`, title: label, onclick }, svg);
  const item = (f: Fragment) => {
    const selected = f.id === ui.currentId;
    const btn = h(
      "button",
      { class: "row-main" + (isShort(f) ? " short" : " long"), type: "button", onclick: () => selectFragment(f.id), "aria-current": selected ? "true" : undefined },
      rowContent(f),
    );
    const actions = [
      action(f, "コピー", copySvg(14), () => copyBody(f.id)),
      f.status === "archived"
        ? action(f, "作業中に戻す", unarchiveSvg(14), () => unarchive(f.id, true))
        : action(f, "アーカイブ", archiveSvg(14), () => archive(f.id)),
    ];
    return h("div", { class: "row" + (selected ? " selected" : ""), "data-id": f.id }, [btn, h("span", { class: "row-actions" }, actions)]);
  };

  const body = h("div", { class: "nav-body" });
  if (ui.filter === "active") {
    body.append(h("div", { class: "nav-section" }, `作業中 ${active.length}`), ...active.map(item));
    if (!active.length) body.append(h("div", { class: "nav-empty" }, "作業中の断片はありません"));
  } else {
    body.append(h("div", { class: "nav-section" }, `アーカイブ ${archived.length}`), ...archived.map(item));
    if (!archived.length) body.append(h("div", { class: "nav-empty" }, "アーカイブはまだありません"));
  }
  const foot = h(
    "button",
    {
      class: "nav-filter",
      type: "button",
      "aria-pressed": String(ui.filter === "archived"),
      onclick: () => {
        ui.filter = ui.filter === "active" ? "archived" : "active";
        renderNav();
      },
    },
    ui.filter === "active" ? `アーカイブ ${archived.length}` : "← 作業中に戻る",
  );
  nav.replaceChildren(head, body, foot);
}

// ---- 描画：エディタ周り ---------------------------------------------------------

function renderBanner() {
  const f = current();
  const banner = $("#banner");
  if (!f || f.status !== "archived") {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  banner.replaceChildren(
    h("span", {}, ["アーカイブした断片です（", timeEl(f.updatedAt), "）。"]),
    h("button", { type: "button", onclick: () => unarchive(f.id) }, "作業中に戻す"),
  );
}

function render() {
  syncSuggest();
  renderHeader();
  renderNav();
  renderBanner();
  renderAttachments();
  $<HTMLButtonElement>("#copy-main").disabled = !current();
}

// ---- 添付した画像（docs/image-attachments.md） ------------------------------------

/** 画像の中身（data URL）。添付の ID ごとに一度だけ読む */
const imageUrls = new Map<string, Promise<string | undefined>>();

function imageUrl(id: string) {
  let p = imageUrls.get(id);
  if (!p) {
    p = backend.attachmentData(id).catch(() => undefined);
    imageUrls.set(id, p);
  }
  return p;
}

function renderAttachments() {
  const f = current();
  const box = $("#attachments");
  const list = f?.attachments ?? [];
  box.hidden = !list.length;
  box.replaceChildren(
    ...list.map((a, i) => {
      const label = a.name ?? `画像 ${i + 1}`;
      const img = h("img", { alt: label, draggable: "false" });
      imageUrl(a.id).then((url) => url && (img.src = url));
      return h("div", { class: "att", "data-id": a.id }, [
        h("button", { class: "att-open", type: "button", title: `${label}（クリックで拡大）`, "aria-label": `${label}を大きく表示`, onclick: () => openImage(a.id, label) }, img),
        h("span", { class: "att-actions" }, [
          h("button", { class: "att-action att-copy", type: "button", title: "コピー", "aria-label": `${label}をコピー`, onclick: () => copyImage(a.id) }, "コピー"),
          h("button", { class: "att-action att-remove", type: "button", title: "添付から外す", "aria-label": `${label}を添付から外す`, onclick: () => removeImage(a.id) }, "×"),
        ]),
      ]);
    }),
  );
}

/** 画像を今の断片に添付する。断片がなければ作る */
async function attachFiles(files: File[]) {
  if (!files.length) return;
  let f = current();
  if (!f) {
    await newFragment();
    f = current();
  }
  if (!f) return;
  await flushSave();
  for (const file of files) {
    const problem = imageProblem(file);
    if (problem) {
      toast(problem, "error");
      continue;
    }
    const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    // 貼り付けた画像は「image.png」のような名前しか持たないので名前を残さない
    const name = file.name && !/^image\.\w+$/.test(file.name) ? file.name : null;
    const u = await guard(backend.addAttachment(f.id, name, data));
    if (!u) break;
    upsert({ ...u, body: current()?.id === u.id ? (current()?.body ?? u.body) : u.body });
  }
  render();
  editor.focus();
}

async function removeImage(id: string) {
  const f = await guard(backend.removeAttachment(id));
  if (!f) return;
  imageUrls.delete(id);
  upsert({ ...f, body: ui.fragments.find((x) => x.id === f.id)?.body ?? f.body });
  render();
  editor.focus();
}

async function copyImage(id: string) {
  if ((await guard(backend.copyAttachment(id).then(() => true))) === true) toast("画像をコピーしました");
}

function openImage(id: string, label: string) {
  const img = $<HTMLImageElement>("#image-view-img");
  img.alt = label;
  img.removeAttribute("src");
  imageUrl(id).then((url) => url && (img.src = url));
  $("#image-view-title").textContent = label;
  $("#image-view-copy").onclick = () => copyImage(id);
  $("#image-view-remove").onclick = () => {
    $<HTMLDialogElement>("#image-view").close();
    removeImage(id);
  };
  $<HTMLDialogElement>("#image-view").showModal();
  $("#image-view-close").focus();
}

// ---- Ctrl+P：断片の検索 ------------------------------------------------------

type SwitchFilter = "all" | "active" | "archived";
const switchFilters: SwitchFilter[] = ["all", "active", "archived"];
const switchFilterLabel: Record<SwitchFilter, string> = { all: "すべて", active: "作業中", archived: "アーカイブ" };

interface SwitchItem {
  section: string;
  fragment: Fragment;
}

const switcher = {
  open: false,
  // 既定は作業中もアーカイブも混ぜて探す。Tab で 作業中 → アーカイブ → すべて と絞り込む
  filter: "all" as SwitchFilter,
  query: "",
  selected: 0,
  items: [] as SwitchItem[],
};

function openSwitcher() {
  switcher.open = true;
  switcher.query = "";
  switcher.selected = 0;
  switcher.filter = "all";
  const input = $<HTMLInputElement>("#switch-input");
  input.value = "";
  renderSwitcher();
  input.focus();
}

function closeSwitcher(focusEditor = true) {
  switcher.open = false;
  $("#switcher").hidden = true;
  if (focusEditor) editor.focus();
}

/** 空白で区切った語をすべて含むか（英字の大文字・小文字は区別しない） */
function matches(q: string, ...texts: string[]) {
  const hay = texts.join("\n").toLowerCase();
  return q.split(/\s+/).filter(Boolean).every((t) => hay.includes(t.toLowerCase()));
}

function switchItems(): SwitchItem[] {
  const q = switcher.query;
  const byNew = (a: Fragment, b: Fragment) => b.updatedAt - a.updatedAt;
  const fits = (f: Fragment) => !isEmpty(f) && matches(q, f.body);
  const items: SwitchItem[] = [];
  if (switcher.filter !== "archived") {
    items.push(...ui.fragments.filter((f) => f.status === "active" && fits(f)).sort(byNew).map((f) => ({ section: "作業中", fragment: f })));
  }
  if (switcher.filter !== "active") {
    items.push(...ui.fragments.filter((f) => f.status === "archived" && fits(f)).sort(byNew).map((f) => ({ section: "アーカイブ", fragment: f })));
  }
  return items;
}

function renderSwitcher() {
  const root = $("#switcher");
  root.hidden = !switcher.open;
  if (!switcher.open) return;
  switcher.items = switchItems();
  switcher.selected = Math.min(switcher.selected, Math.max(0, switcher.items.length - 1));
  $("#switch-pills").replaceChildren(
    ...switchFilters.map((k) =>
      h(
        "button",
        {
          type: "button",
          class: "pill" + (switcher.filter === k ? " on" : ""),
          tabindex: "-1",
          onmousedown: (e: Event) => e.preventDefault(),
          onclick: () => {
            switcher.filter = k;
            switcher.selected = 0;
            renderSwitcher();
          },
        },
        switchFilterLabel[k],
      ),
    ),
  );
  const list = $("#switch-list");
  list.replaceChildren();
  let section = "";
  switcher.items.forEach((it, i) => {
    if (it.section !== section) {
      section = it.section;
      list.append(h("div", { class: "at-section" }, section));
    }
    const sel = i === switcher.selected;
    list.append(
      h(
        "div",
        {
          class: "switch-item" + (sel ? " selected" : ""),
          role: "option",
          "aria-selected": String(sel),
          onmousedown: (e: Event) => e.preventDefault(),
          onmousemove: () => {
            if (switcher.selected !== i) {
              switcher.selected = i;
              renderSwitcher();
            }
          },
          onclick: () => {
            switcher.selected = i;
            openSwitchItem();
          },
        },
        // 横の一覧と同じ2段（1段目にタイトル、2段目に日時と本文の続き）
        [h("span", { class: "switch-main" + (isShort(it.fragment) ? " short" : " long") }, rowContent(it.fragment))],
      ),
    );
  });
  if (!switcher.items.length) list.append(h("div", { class: "at-empty" }, "一致する断片はありません"));
  revealWithMargin(list.querySelector(".selected"));
}

async function openSwitchItem() {
  const it = switcher.items[switcher.selected];
  if (!it) return;
  closeSwitcher(false);
  // 横の一覧も開いた断片の側（作業中／アーカイブ）に合わせる
  ui.filter = it.fragment.status;
  await selectFragment(it.fragment.id);
}

function switcherKey(e: KeyboardEvent) {
  const k = e.key;
  if (k === "Escape") closeSwitcher();
  else if (k === "ArrowDown") switcher.selected = Math.min(switcher.items.length - 1, switcher.selected + 1);
  else if (k === "ArrowUp") switcher.selected = Math.max(0, switcher.selected - 1);
  else if (k === "Tab") {
    const i = switchFilters.indexOf(switcher.filter);
    switcher.filter = switchFilters[(i + (e.shiftKey ? switchFilters.length - 1 : 1)) % switchFilters.length];
    switcher.selected = 0;
  } else if (k === "Enter" && e.ctrlKey) {
    // 開かずにそのままコピーする
    if (!e.repeat) {
      const it = switcher.items[switcher.selected];
      closeSwitcher();
      if (it) copyBody(it.fragment.id);
    }
  } else if (k === "Enter") openSwitchItem();
  else if ((k === "n" || k === "N") && e.ctrlKey) {
    closeSwitcher(false);
    newFragment();
  } else return;
  e.preventDefault();
  e.stopPropagation();
  if (switcher.open) renderSwitcher();
}

// ---- 表示設定 ---------------------------------------------------------------

// 画面の設定（getUiSetting / setUiSetting）のキー。空は既定
const FONT_SETTING = "editor_font";
const FONT_SIZE_SETTING = "editor_font_size";
const LINE_HEIGHT_SETTING = "editor_line_height";

/** 保存済みの表示設定 */
let display: DisplaySettings = { editorFont: null, editorFontSize: null, editorLineHeight: null };
let displaySaved = false;

function setDisplay(d: DisplaySettings) {
  applyDisplay(d);
  // 行の高さが変わるので測り直す
  editor.view.requestMeasure();
}

/** ダイアログで選んでいる値 */
function displayFromForm(): DisplaySettings {
  return normalizeDisplay({
    editorFont: $<HTMLSelectElement>("#editor-font").value,
    editorFontSize: Number($<HTMLSelectElement>("#editor-font-size").value),
    editorLineHeight: Number($<HTMLSelectElement>("#editor-line-height").value),
  });
}

function openDisplay() {
  closeMenu();
  const font = $<HTMLSelectElement>("#editor-font");
  font.replaceChildren(
    h("option", { value: "" }, "既定（Yu Gothic UI ほか）"),
    ...EDITOR_FONTS.map((f) => h("option", { value: f.family }, f.label)),
  );
  font.value = display.editorFont ?? "";
  const size = $<HTMLSelectElement>("#editor-font-size");
  size.replaceChildren(
    ...EDITOR_FONT_SIZES.map((n) => h("option", { value: String(n) }, n === DEFAULT_EDITOR_FONT_SIZE ? `${n}（既定）` : String(n))),
  );
  size.value = String(display.editorFontSize ?? DEFAULT_EDITOR_FONT_SIZE);
  const lineHeight = $<HTMLSelectElement>("#editor-line-height");
  lineHeight.replaceChildren(
    ...EDITOR_LINE_HEIGHTS.map((n) =>
      h("option", { value: String(n) }, n === DEFAULT_EDITOR_LINE_HEIGHT ? `${n.toFixed(1)}（既定）` : n.toFixed(1)),
    ),
  );
  lineHeight.value = String(display.editorLineHeight ?? DEFAULT_EDITOR_LINE_HEIGHT);
  $<HTMLInputElement>("#ghost-on").checked = ghostOn;
  setDisplay(display);
  displaySaved = false;
  $<HTMLDialogElement>("#display").showModal();
  font.focus();
}

async function saveDisplay(e: Event) {
  e.preventDefault();
  const d = displayFromForm();
  const ghost = $<HTMLInputElement>("#ghost-on").checked;
  const saved = await guard(
    Promise.all([
      backend.setUiSetting(FONT_SETTING, d.editorFont ?? ""),
      backend.setUiSetting(FONT_SIZE_SETTING, d.editorFontSize ? String(d.editorFontSize) : ""),
      backend.setUiSetting(LINE_HEIGHT_SETTING, d.editorLineHeight ? String(d.editorLineHeight) : ""),
      backend.setUiSetting(GHOST_SETTING, ghost ? "on" : "off"),
    ]).then(() => true),
  );
  if (!saved) return;
  display = d;
  ghostOn = ghost;
  displaySaved = true;
  $<HTMLDialogElement>("#display").close();
}

async function loadDisplay(): Promise<DisplaySettings> {
  const get = (key: string) => backend.getUiSetting(key).catch(() => null);
  const [font, size, lineHeight] = await Promise.all([get(FONT_SETTING), get(FONT_SIZE_SETTING), get(LINE_HEIGHT_SETTING)]);
  return normalizeDisplay({ editorFont: font, editorFontSize: size === null ? null : Number(size), editorLineHeight: lineHeight === null ? null : Number(lineHeight) });
}

/** 保存せずに閉じたら（キャンセル、Esc）元の表示に戻す */
function onDisplayClosed() {
  if (!displaySaved) setDisplay(display);
  editor.focus();
  editor.refreshGhost();
}

// ---- データの書き出しと読み込み ---------------------------------------------------

async function exportData() {
  closeMenu();
  await flushSave();
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const path = await guard(backend.pickExportPath(`prompt-memo-${stamp}.json`));
  if (!path) return;
  const n = await guard(backend.exportData(path));
  if (n !== undefined) toast(`断片 ${n} 件を書き出しました（添付した画像を含む）`);
}

async function importData() {
  closeMenu();
  await flushSave();
  const path = await guard(backend.pickImportPath());
  if (!path) return;
  const sum = await guard(backend.importData(path));
  if (!sum) return;
  await loadFragments();
  const parts = [
    sum.fragmentsAdded && `断片 ${sum.fragmentsAdded} 件を追加`,
    sum.fragmentsUpdated && `${sum.fragmentsUpdated} 件を更新`,
    sum.attachmentsAdded && `画像 ${sum.attachmentsAdded} 枚を取り込み`,
  ].filter(Boolean);
  toast(parts.length ? `${parts.join("、")}しました` : "新しいデータはありませんでした");
}

// ---- 折り返し ---------------------------------------------------------------

async function loadWrap() {
  wrapOn = (await backend.getUiSetting(WRAP_SETTING).catch(() => null)) !== "off";
}

/** その場で切り替えて覚えておく（表示設定のダイアログを開かずに済むように） */
function toggleWrap() {
  wrapOn = !wrapOn;
  editor.setWrap(wrapOn);
  renderHeader();
  guard(backend.setUiSetting(WRAP_SETTING, wrapOn ? "on" : "off"));
}

// ---- キー操作 ---------------------------------------------------------------

function onKey(e: KeyboardEvent) {
  if (switcher.open) return switcherKey(e);
  if (dialogOpen()) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  // アプリの操作はエディタのキー割り当てより優先する
  const handled = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  if (ctrl && e.key === "Enter") {
    handled();
    // 押し続けたときのキーリピートでは繰り返さない
    if (!e.repeat) copyBody();
  } else if (ctrl && key === "p") {
    handled();
    openSwitcher();
  } else if (ctrl && key === "n") {
    handled();
    newFragment();
  } else if (ctrl && key === "b") {
    handled();
    ui.listHidden = !ui.listHidden;
    render();
  } else if (ctrl && e.shiftKey && key === "s") {
    handled();
    selectionToFragment();
  } else if (e.altKey && !ctrl && !e.shiftKey && e.code === "KeyZ") {
    // VS Code と同じ Alt+Z。キー配列や IME に左右されないよう e.code で見る
    handled();
    toggleWrap();
  } else if (e.key === "Escape") {
    if (editor.popupOpen()) return;
    if (ui.menuOpen) {
      closeMenu();
    } else {
      e.preventDefault();
      flushSave().then(() => backend.hideWindow());
    }
  }
}

// ---- 組み立て ---------------------------------------------------------------

function shell() {
  document.body.innerHTML = `
  <div id="app">
    <header id="header" data-tauri-drag-region>
      <button id="list-toggle" class="icon-button" type="button" aria-label="断片の一覧（Ctrl+B）" title="断片の一覧（Ctrl+B）">☰</button>
      <span class="app-name" data-tauri-drag-region>プロンプトメモ</span>
      <div class="drag-spacer" data-tauri-drag-region></div>
      <button id="archive-button" class="icon-button" type="button"></button>
      <button id="wrap-button" class="icon-button" type="button" aria-label="折り返し（Alt+Z）" title="折り返し（Alt+Z）">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M3 12h15a3 3 0 0 1 0 6h-4M16 16l-2 2 2 2M3 18h7"></path></svg>
      </button>
      <div class="menu-wrap">
        <button id="menu-button" class="icon-button" type="button" aria-label="メニュー" title="メニュー" aria-haspopup="menu">⋯</button>
        <div id="app-menu" class="menu" role="menu" hidden>
          <button class="menu-item" role="menuitem" id="export-data" type="button">データを書き出す…</button>
          <button class="menu-item" role="menuitem" id="import-data" type="button">データを読み込む…</button>
          <hr />
          <button class="menu-item" role="menuitem" id="open-display" type="button">表示設定…</button>
        </div>
      </div>
    </header>
    <div id="main">
      <nav id="nav" aria-label="断片の一覧"></nav>
      <section id="pane">
        <div id="banner" class="banner" hidden></div>
        <div id="attachments" class="attachments" aria-label="添付した画像" hidden></div>
        <div id="editor"></div>
        <div class="pane-float">
          <button id="copy-main" class="copy-main" type="button" title="本文をクリップボードにコピー（Ctrl+Enter）">コピー<kbd>Ctrl+Enter</kbd></button>
        </div>
      </section>
    </div>
    <div id="switcher" class="switcher" hidden>
      <div class="switch-backdrop"></div>
      <div class="switch-panel" role="dialog" aria-label="断片を検索">
        <label class="switch-search">
          <input id="switch-input" type="text" placeholder="断片を検索（アーカイブも含む）…" aria-label="断片を検索" autocomplete="off" />
          <span id="switch-pills" class="pills"></span>
        </label>
        <div id="switch-list" class="switch-list" role="listbox"></div>
        <div class="at-foot"><span>Enter 開く</span><span>Ctrl+Enter コピー</span><span>Ctrl+N 新規</span><span>Tab フィルタ</span></div>
      </div>
    </div>
    <dialog id="display">
      <form id="display-form" method="dialog">
        <h2>表示設定</h2>
        <div class="field-row">
          <label class="grow">エディタのフォント<span class="hint">PC に入っていないフォントは既定のフォントで表示します</span>
            <select id="editor-font"></select></label>
          <label>文字サイズ<span class="hint">px</span>
            <select id="editor-font-size"></select></label>
          <label>行の高さ<span class="hint">倍</span>
            <select id="editor-line-height"></select></label>
        </div>
        <div id="font-preview" class="font-preview" aria-hidden="true">プロンプトの1行目がタイトルになります
src/lib/auth.ts の refreshToken · 0O 1lI</div>
        <label class="check"><span><input id="ghost-on" type="checkbox" /> 入力中に、過去の入力から続きの候補を出す</span>
          <span class="hint">断片の本文（アーカイブしたものも含む）から探します。Tab で確定、Ctrl+→ で 1 語ずつ確定。一覧は Ctrl+Space（または Ctrl+J）</span></label>
        <div class="dialog-actions">
          <span class="spacer"></span>
          <button id="display-cancel" type="button">キャンセル</button>
          <button type="submit" class="primary">保存</button>
        </div>
      </form>
    </dialog>
    <dialog id="image-view" class="image-view">
      <form method="dialog">
        <h2 id="image-view-title"></h2>
        <img id="image-view-img" alt="" />
        <div class="dialog-actions">
          <button id="image-view-remove" type="button" class="danger">添付から外す</button>
          <span class="spacer"></span>
          <button id="image-view-copy" type="button">コピー</button>
          <button id="image-view-close" type="submit" class="primary">閉じる</button>
        </div>
      </form>
    </dialog>
    <div id="toasts" aria-live="polite"></div>
  </div>`;
}

function wire() {
  $("#list-toggle").onclick = () => {
    ui.listHidden = !ui.listHidden;
    render();
  };
  $("#archive-button").onclick = () => {
    const f = current();
    if (!f) return;
    if (f.status === "archived") unarchive(f.id);
    else archive(f.id);
  };
  $("#wrap-button").onclick = () => {
    toggleWrap();
    editor.focus();
  };
  $("#menu-button").onclick = () => {
    ui.menuOpen = !ui.menuOpen;
    renderMenu();
  };
  $("#export-data").onclick = exportData;
  $("#import-data").onclick = importData;
  $("#open-display").onclick = openDisplay;
  $("#copy-main").onclick = () => copyBody();
  document.addEventListener("mousedown", (e) => {
    if (ui.menuOpen && !$(".menu-wrap").contains(e.target as Node)) closeMenu();
  });
  const sw = $<HTMLInputElement>("#switch-input");
  sw.addEventListener("input", () => {
    switcher.query = sw.value;
    switcher.selected = 0;
    renderSwitcher();
  });
  $(".switch-backdrop").onclick = () => closeSwitcher();
  $("#display-form").addEventListener("submit", saveDisplay);
  $("#display-cancel").onclick = () => $<HTMLDialogElement>("#display").close();
  $("#display").addEventListener("close", onDisplayClosed);
  // 選んだ時点でエディタにも反映して見比べられるようにする
  for (const id of ["#editor-font", "#editor-font-size", "#editor-line-height"]) $(id).addEventListener("change", () => setDisplay(displayFromForm()));
  document.addEventListener("keydown", onKey, true);
  $("#image-view").addEventListener("close", () => editor.focus());
  // 画像だけを貼り付けたら添付する（文字列もあればエディタが文字列を貼る）
  $("#editor").addEventListener(
    "paste",
    (e) => {
      const files = pastedImages(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      attachFiles(files);
    },
    true,
  );
  // ファイルのドロップ。エディタに文字列として入らないよう先に受け取る
  const pane = $("#pane");
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  pane.addEventListener(
    "dragover",
    (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = "copy";
      pane.classList.add("drop-target");
    },
    true,
  );
  pane.addEventListener("dragleave", (e) => {
    if (!pane.contains(e.relatedTarget as Node | null)) pane.classList.remove("drop-target");
  });
  pane.addEventListener(
    "drop",
    (e) => {
      pane.classList.remove("drop-target");
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      attachFiles(pastedImages(e.dataTransfer, true));
    },
    true,
  );
}

function onSummoned() {
  if (switcher.open) closeSwitcher(false);
  if (dialogOpen()) return;
  render();
  editor.focus();
}

async function main() {
  shell();
  backend = await createBackend();
  display = await loadDisplay();
  await Promise.all([loadSuggestSettings(), loadWrap()]);
  applyDisplay(display);
  document.body.classList.toggle("in-browser", !inTauri);
  editor = createEditor($("#editor"), {
    onChange: scheduleSave,
    history: {
      index: suggest,
      ghostEnabled: () => ghostOn,
      onExclude: excludeSuggestion,
    },
    wrap: wrapOn,
    overlay: () => document.querySelector(".pane-float"),
  });
  wire();
  backend.onSummoned(onSummoned);
  await loadFragments();
  const problem = await backend.hotkeyProblem().catch(() => null);
  if (problem) toast(problem, "error");
}

main();
