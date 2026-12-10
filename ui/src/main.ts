import "./style.css";
import {
  type AppState,
  type Backend,
  type CallerInput,
  type ConfirmReason,
  type Fragment,
  type InputSnapshot,
  type RepoStatus,
  type SendMode,
  type UpdateInfo,
  type Workspace,
  createBackend,
  inTauri,
} from "./api";
import { type DraftEditor, createEditor } from "./editor";
import { archiveSvg, fullTime, h, pinSvg, revealWithMargin, timeEl, unarchiveSvg } from "./dom";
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
import { parseTokens, renderLabels } from "./tokens";
import { MAX_CLIP, SuggestIndex } from "./suggest";
import { bytesToBase64, imageProblem, pastedImages } from "./image";

// ---- 状態 -------------------------------------------------------------------

interface UiState {
  app: AppState;
  fragments: Fragment[];
  currentId: string | null;
  filter: "active" | "archived";
  listHidden: boolean;
  expanded: boolean;
  sendMenuOpen: boolean;
  wsMenuOpen: boolean;
}

let backend: Backend;
let editor: DraftEditor;
const ui: UiState = {
  app: { workspaces: [], currentWorkspaceId: null, target: null, repoStatus: [] },
  fragments: [],
  currentId: null,
  filter: "active",
  listHidden: false,
  expanded: false,
  sendMenuOpen: false,
  wsMenuOpen: false,
};

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const current = () => ui.fragments.find((f) => f.id === ui.currentId) ?? null;
const currentWs = () => ui.app.workspaces.find((w) => w.id === ui.app.currentWorkspaceId) ?? null;
const syncing = () => ui.app.repoStatus.some((r) => r.state === "pending" || r.state === "syncing");
const dialogOpen = () => document.querySelector("dialog[open]") !== null;

// ---- 過去の入力からの補完 -------------------------------------------------------

// 画面の設定のキー
const GHOST_SETTING = "suggest_ghost";
const WRAP_SETTING = "editor_wrap";
const EXCLUDES_SETTING = "suggest_excludes";
/** クリップボード履歴から読む件数（Windows の履歴の上限） */
const CLIP_LIMIT = 25;

const suggest = new SuggestIndex();
let clips: string[] = [];
let ghostOn = true;
/** 長い行を折り返すか（ヘッダーのボタンと Alt+Z で切り替える） */
let wrapOn = true;

/** 補完の出所を今の断片とクリップボード履歴に合わせる（本文が変わったものだけ作り直す） */
function syncSuggest() {
  const keys = new Set<string>();
  for (const f of ui.fragments) {
    // 今編集している断片は、エディタが打ちかけの行を除いて渡す
    if (f.id === ui.currentId) continue;
    const key = `f:${f.id}`;
    keys.add(key);
    suggest.setSource(key, f.body, { time: f.updatedAt, pinned: f.pinned });
  }
  const now = Date.now();
  clips.forEach((c, i) => {
    const key = `c:${c}`;
    if (c.length > MAX_CLIP || keys.has(key)) return;
    keys.add(key);
    suggest.setSource(key, c, { time: now - i * 1000, pinned: false });
  });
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

async function loadClips() {
  clips = (await backend.clipboardHistory(CLIP_LIMIT).catch(() => null)) ?? [];
  syncSuggest();
  editor.refreshGhost();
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
  if (prev && prev.id !== id && isEmpty(prev) && prev.status === "active") {
    ui.fragments = ui.fragments.filter((f) => f.id !== prev.id);
    guard(backend.deleteFragment(prev.id));
  }
  ui.currentId = id;
  editor.setDoc(current()?.body ?? "");
  render();
  if (focus) editor.focus();
}

async function newFragment(body = "", open = true) {
  const ws = ui.app.currentWorkspaceId;
  if (!ws) {
    openSettings(null);
    return;
  }
  const existing = current();
  if (open && !body && existing && isEmpty(existing)) {
    editor.focus();
    return;
  }
  const f = await guard(backend.createFragment(ws, body));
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
  const f = await guard(backend.setStatus(id, "archived"));
  if (!f) return;
  upsert(f);
  if (ui.currentId === id && ui.filter === "active") {
    const n = nextActive(id);
    if (n) await selectFragment(n.id, false);
    else await newFragment();
  }
  render();
}

/** stay: 一覧のアーカイブ表示から戻すときは表示を切り替えない */
async function unarchive(id: string, stay = false) {
  const f = await guard(backend.setStatus(id, "active"));
  if (f) upsert(f);
  if (!stay) ui.filter = "active";
  render();
}

async function togglePin(id = ui.currentId) {
  const f = ui.fragments.find((x) => x.id === id);
  if (!f) return;
  const u = await guard(backend.setPinned(f.id, !f.pinned));
  if (u) upsert(u);
  render();
}

async function duplicateCurrent(id = ui.currentId) {
  if (!id) return;
  const f = await guard(backend.duplicate(id));
  if (!f) return;
  upsert(f);
  ui.filter = "active";
  await selectFragment(f.id);
}

/** 送信中（キーリピートや連打で二重に貼らないため） */
let sending = false;

async function send(keep: boolean, id = ui.currentId, mode: SendMode = "auto") {
  ui.sendMenuOpen = false;
  if (!id || sending) return;
  sending = true;
  try {
    await sendNow(keep, id, mode);
  } finally {
    sending = false;
  }
}

async function sendNow(keep: boolean, id: string, mode: SendMode) {
  await flushSave();
  const f = ui.fragments.find((x) => x.id === id);
  if (!f) return;
  if (!renderLabels(f.body).trim() && !f.attachments.length) {
    toast("本文が空です", "error");
    return;
  }
  const dest = ui.app.target?.displayName ?? "呼び出し元";
  const r = await guard(backend.send(id, keep, mode));
  if (!r) return;
  if (r.kind === "unchanged") {
    toast("呼び出し元の入力と同じなので送りませんでした");
    return;
  }
  if (r.kind === "notPasted") {
    toast(`${dest} に貼り付けられませんでした。送る文はクリップボードに入っています`, "error");
    return;
  }
  if (r.kind === "confirm") {
    openSendConfirm(id, keep, r.reason, r.canReplace);
    return;
  }
  upsert(r.fragment);
  if (r.kind === "mismatch") {
    render();
    const images = r.fragment.attachments.length ? "画像は送っていません。" : "";
    toast(`${dest} の入力欄が送った文と違うようです。確かめてください（断片は残しています）。${images}`, "error");
    return;
  }
  if (r.kind === "copied") {
    render();
    toast(r.fragment.attachments.length ? "本文をコピーしました。画像はサムネイルのコピーから貼り付けてください" : "クリップボードにコピーしました");
    return;
  }
  if (!keep && ui.currentId === id) {
    const n = nextActive(id);
    if (n) await selectFragment(n.id, false);
    else await newFragment();
  }
  render();
  const images = r.images ? `（画像 ${r.images} 枚）` : "";
  toast(keep ? `${dest} に送信しました${images}（残しています）` : `${dest} に送信してアーカイブしました${images}`);
  if (r.imageNote) toast(r.imageNote, "error");
}

// ---- 差分で送れないときの確認（docs/caller-import.md 4.1） ------------------------

const CONFIRM_MESSAGES: Record<ConfirmReason, string> = {
  edited: "取り込んだ部分を変えています。",
  inputChanged: "呼び出し元の入力が、取り込んだときから変わっています。置き換えると、呼び出し元で打った分も消えます。",
  unreadable: "呼び出し元の入力欄を確かめられませんでした。置き換えると、入力欄の中身はすべて消えます。",
  targetChanged: "送信先が、取り込んだときのウィンドウと違います。",
  selectFailed: "呼び出し元の入力欄の中身を選択できなかったので、送りませんでした。",
};

let pendingConfirm: { id: string; keep: boolean } | null = null;

function openSendConfirm(id: string, keep: boolean, reason: ConfirmReason, canReplace: boolean) {
  pendingConfirm = { id, keep };
  const dest = ui.app.target?.displayName ?? "呼び出し元";
  $("#confirm-message").textContent = CONFIRM_MESSAGES[reason];
  const hint = $("#confirm-hint");
  hint.hidden = canReplace;
  hint.textContent = `${dest} では入力欄を丸ごと置き換えられないので、コピーして貼り付けてください。`;
  $("#confirm-replace").hidden = !canReplace;
  const dlg = $<HTMLDialogElement>("#send-confirm");
  if (!dlg.open) dlg.showModal();
  $("#confirm-copy").focus();
}

function closeSendConfirm(mode: SendMode | null) {
  const p = pendingConfirm;
  pendingConfirm = null;
  $<HTMLDialogElement>("#send-confirm").close();
  if (p && mode) send(p.keep, p.id, mode);
  else editor.focus();
}

// ---- 呼び出し元の入力の取り込み（docs/caller-import.md） --------------------------

const inputText = (i: InputSnapshot) => i.before + i.selected + i.after;
const sameInput = (a: InputSnapshot, b: InputSnapshot) => a.before === b.before && a.selected === b.selected && a.after === b.after;

/** 取り込んだまま手を加えていない断片（空の断片と同じに扱い、使い回す） */
function untouchedImport(f: Fragment) {
  return !!f.origin && f.body === inputText(f.origin) && !f.attachments.length;
}

/** 取り込んだ断片のカーソルを、呼び出し元のキャレット（書き足した分の後ろ）に合わせる */
function placeCaret(f: Fragment) {
  const o = f.origin;
  if (!o) return;
  const body = f.body;
  if (body === inputText(o)) editor.setSelection(o.before.length, o.before.length + o.selected.length);
  else if (body.length >= o.before.length + o.after.length && body.startsWith(o.before) && body.endsWith(o.after))
    editor.setSelection(body.length - o.after.length);
}

/** ホットキーで呼び出したとき、呼び出し元のテキスト欄にあった文字列を新しい断片に取り込む */
async function openCallerInput(input: CallerInput) {
  const ws = ui.app.currentWorkspaceId;
  if (!ws) return;
  await flushSave();
  ui.filter = "active";
  // 同じ入力欄から呼び出し直した（中身が取り込んだときのまま）なら、取り込んだ断片をそのまま開く
  const handle = ui.app.target?.handle;
  const same = ui.fragments.find((f) => f.status === "active" && f.origin && f.origin.window === handle && sameInput(f.origin, input));
  if (same) {
    await selectFragment(same.id);
    placeCaret(same);
    return;
  }
  const cur = current();
  const reusable = cur && cur.status === "active" && (isEmpty(cur) || untouchedImport(cur)) ? cur : null;
  const importable = input.importable && inputText(input) !== "";
  if (!importable && (!reusable || isEmpty(reusable))) {
    // 空の新しい断片（今の断片が空ならそれを使う）
    await newFragment();
    return;
  }
  const f = await guard(backend.importCaller(ws, reusable?.id ?? null));
  if (!f) return;
  upsert(f);
  await selectFragment(f.id);
  placeCaret(f);
}

async function selectionToFragment() {
  const text = editor.getSelection();
  if (!text.trim()) {
    toast("選択範囲がありません");
    return;
  }
  await newFragment(text, false);
}

async function loadWorkspace(focus = true) {
  const ws = ui.app.currentWorkspaceId;
  ui.fragments = ws ? ((await guard(backend.listFragments(ws))) ?? []) : [];
  const keep = ui.fragments.find((f) => f.id === ui.currentId && f.status === "active");
  const first = keep ?? ui.fragments.filter((f) => f.status === "active" && !f.pinned).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  ui.filter = "active";
  if (first) await selectFragment(first.id, focus);
  else if (ws) await newFragment();
  else {
    ui.currentId = null;
    editor.setDoc("");
    render();
  }
}

async function switchWorkspace(id: string) {
  ui.wsMenuOpen = false;
  await flushSave();
  await guard(backend.setCurrentWorkspace(id));
  ui.app.currentWorkspaceId = id;
  ui.currentId = null;
  await loadWorkspace();
}

// ---- 描画：ヘッダー -----------------------------------------------------------

function renderHeader() {
  const ws = currentWs();
  $("#list-toggle").setAttribute("aria-pressed", String(!ui.listHidden));
  $("#ws-button").textContent = `${ws?.name ?? "ワークスペースを作成"} ▾`;
  $("#repo-chips").replaceChildren(
    ...(ws?.repos ?? []).map((r) => {
      const st = ui.app.repoStatus.find((s) => s.repo === r.name && s.source === r.source);
      const state = st?.state ?? "pending";
      const title = state === "error" ? `取得に失敗: ${st?.message ?? ""}` : state === "ready" ? `${r.source}（${fullTime(st?.indexedAt ?? 0)}に取得）` : `${r.source}（取得中）`;
      return h("span", { class: `repo-pill mono state-${state}`, title, "data-tauri-drag-region": true }, r.name);
    }),
  );
  const f = current();
  const pin = $("#pin-button");
  pin.hidden = !f;
  pin.setAttribute("aria-pressed", String(!!f?.pinned));
  pin.setAttribute("aria-label", f?.pinned ? "ピン留めを外す" : "ピン留め");
  pin.title = f?.pinned ? "ピン留めを外す" : "ピン留め";
  const arch = $("#archive-button");
  arch.hidden = !f || f.status === "archived";
  $("#wrap-button").setAttribute("aria-pressed", String(wrapOn));
  $("#expand-button").setAttribute("aria-label", ui.expanded ? "小さくする" : "広げる");
  $("#expand-button").title = ui.expanded ? "小さくする" : "広げる";
  renderWsMenu();
}

function renderWsMenu() {
  const menu = $("#ws-menu");
  menu.hidden = !ui.wsMenuOpen;
  $("#ws-button").setAttribute("aria-expanded", String(ui.wsMenuOpen));
  if (!ui.wsMenuOpen) return;
  menu.replaceChildren(
    ...ui.app.workspaces.map((w) =>
      h(
        "button",
        { class: "menu-item" + (w.id === ui.app.currentWorkspaceId ? " on" : ""), role: "menuitem", onclick: () => switchWorkspace(w.id) },
        [h("span", {}, w.name), h("span", { class: "muted mono" }, w.repos.map((r) => r.name).join(" · "))],
      ),
    ),
    h("hr"),
    h("button", { class: "menu-item", role: "menuitem", hidden: !currentWs(), onclick: () => openSettings(currentWs()) }, "このワークスペースを編集…"),
    h("button", { class: "menu-item", role: "menuitem", onclick: () => openSettings(null) }, "新しいワークスペース…"),
    h("button", { class: "menu-item", role: "menuitem", onclick: () => { ui.wsMenuOpen = false; renderWsMenu(); guard(backend.refreshRepos()); toast("リポジトリを取得しています"); } }, "リポジトリを今すぐ取得"),
    h("hr"),
    h("button", { class: "menu-item", role: "menuitem", id: "export-data", onclick: exportData }, "データを書き出す…"),
    h("button", { class: "menu-item", role: "menuitem", id: "import-data", onclick: importData }, "データを読み込む…"),
    h("hr"),
    h("button", { class: "menu-item", role: "menuitem", onclick: openDisplay }, "表示設定…"),
    h("button", { class: "menu-item", role: "menuitem", id: "check-update", onclick: checkUpdate }, "更新を確認"),
  );
}

// ---- 描画：一覧 ---------------------------------------------------------------

/** 1行で詰めて表示できる短い断片か */
function isShort(f: Fragment) {
  const text = renderLabels(f.body).trim();
  return !text.includes("\n") && text.length <= 48;
}

function leadToken(f: Fragment) {
  const t = parseTokens(f.body.trim());
  return t.length && t[0].from === 0 ? t[0] : null;
}

/** タイトル（1行目）より後ろの本文を1行に詰めたもの。1行しかなければ本文全体 */
function previewText(f: Fragment) {
  const lines = renderLabels(f.body).trim().split("\n");
  const rest = lines.slice(1).join(" ").replace(/\s+/g, " ").trim();
  return rest || lines[0].replace(/\s+/g, " ").trim();
}

function rowContent(f: Fragment) {
  const sent = f.status === "archived" && f.lastSentAt;
  const images = f.attachments.length ? ` · 画像 ${f.attachments.length} 枚` : "";
  const meta = (tail: string) =>
    h("span", { class: "row-preview" }, [timeEl(sent ? f.lastSentAt! : f.updatedAt), `${sent ? `に${f.lastSentTo ?? ""}へ送信` : ""}${images}${tail}`]);
  if (isShort(f)) {
    // 短い断片は本文がタイトルに収まるので、2段目は日時だけにする
    const lead = leadToken(f);
    if (!lead) return [h("span", { class: "row-title" }, f.displayTitle), meta("")];
    // 先頭の参照はチップ風に、続きはそのまま（参照だけの断片はタイトル＝件名やパスを添える）
    const rest = renderLabels(f.body.trim().slice(lead.to)).trim();
    const second = rest || (f.displayTitle === lead.token.label ? "" : f.displayTitle);
    return [
      h("span", { class: "row-line" }, [h("span", { class: "mono lead" }, lead.token.label), second ? h("span", { class: "row-title" }, second) : null]),
      meta(""),
    ];
  }
  return [h("span", { class: "row-title" }, f.displayTitle), meta(` · ${previewText(f)}`)];
}

function renderNav() {
  const nav = $("#nav");
  nav.hidden = ui.listHidden;
  document.body.classList.toggle("list-hidden", ui.listHidden);
  const active = ui.fragments.filter((f) => f.status === "active");
  const pinned = active.filter((f) => f.pinned);
  const working = active.filter((f) => !f.pinned).sort((a, b) => b.updatedAt - a.updatedAt);
  const archived = ui.fragments.filter((f) => f.status === "archived").sort((a, b) => (b.lastSentAt ?? b.updatedAt) - (a.lastSentAt ?? a.updatedAt));

  const head = h("div", { class: "nav-head" }, [
    h("button", { class: "nav-search", type: "button", onclick: () => openSwitcher() }, [h("span", {}, "検索"), h("kbd", {}, "Ctrl+P")]),
    h("button", { class: "icon-button", type: "button", "aria-label": "新しい断片（Ctrl+N）", title: "新しい断片（Ctrl+N）", onclick: () => newFragment() }, "＋"),
  ]);

  // 行の右端にホバー（またはフォーカス）したときだけ出す操作
  const action = (f: Fragment, label: string, svg: SVGSVGElement, onclick: () => void, pressed?: boolean) =>
    h("button", { class: "row-action", type: "button", "aria-label": `${label}：${f.displayTitle}`, title: label, "aria-pressed": pressed === undefined ? undefined : String(pressed), onclick }, svg);
  const item = (f: Fragment) => {
    const selected = f.id === ui.currentId;
    const btn = h(
      "button",
      { class: "row-main" + (isShort(f) ? " short" : " long"), type: "button", onclick: () => selectFragment(f.id), "aria-current": selected ? "true" : undefined },
      rowContent(f),
    );
    const actions =
      f.status === "archived"
        ? [action(f, "作業中に戻す", unarchiveSvg(14), () => unarchive(f.id, true))]
        : [
            action(f, f.pinned ? "ピン留めを外す" : "ピン留め", pinSvg(14), () => togglePin(f.id), f.pinned),
            action(f, "アーカイブ", archiveSvg(14), () => archive(f.id)),
          ];
    return h("div", { class: "row" + (selected ? " selected" : ""), "data-id": f.id }, [btn, h("span", { class: "row-actions" }, actions)]);
  };

  const body = h("div", { class: "nav-body" });
  if (ui.filter === "active") {
    if (pinned.length) {
      body.append(h("div", { class: "nav-section" }, "ピン留め"), ...pinned.map(item));
    }
    body.append(h("div", { class: "nav-section" }, `作業中 ${working.length}`), ...working.map(item));
    if (!working.length) body.append(h("div", { class: "nav-empty" }, "作業中の断片はありません"));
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

// ---- 描画：エディタ周り・送信ボタン ---------------------------------------------

function renderBanner() {
  const f = current();
  const banner = $("#banner");
  if (!f || f.status !== "archived") {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  banner.replaceChildren(
    h("span", {}, ["アーカイブした断片です。", ...(f.lastSentAt ? [timeEl(f.lastSentAt), `に${f.lastSentTo ?? ""}へ送信済み。`] : [])]),
    h("button", { type: "button", onclick: () => duplicateCurrent() }, "複製して使う"),
    h("button", { type: "button", onclick: () => unarchive(f.id) }, "作業中に戻す"),
  );
}

function renderSend() {
  const dest = ui.app.target?.displayName ?? "呼び出し元";
  const main = $<HTMLButtonElement>("#send-main");
  main.textContent = `${dest}に送信`;
  main.title = `${ui.app.target?.title ?? dest} に送信してアーカイブ（Ctrl+Enter）`;
  const menu = $("#send-menu");
  menu.hidden = !ui.sendMenuOpen;
  $("#send-more").setAttribute("aria-expanded", String(ui.sendMenuOpen));
  const disabled = !current();
  main.disabled = disabled;
  $<HTMLButtonElement>("#send-more").disabled = disabled;
}

function render() {
  syncSuggest();
  renderHeader();
  renderNav();
  renderBanner();
  renderAttachments();
  renderSend();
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
  if (!f || f.status === "archived") {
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

// ---- Ctrl+P：断片の切り替え ----------------------------------------------------

type SwitchFilter = "all" | "active" | "archived";
const switchFilters: SwitchFilter[] = ["all", "active", "archived"];
const switchFilterLabel: Record<SwitchFilter, string> = { all: "すべて", active: "作業中", archived: "アーカイブ" };

interface SwitchItem {
  section: string;
  fragment?: Fragment;
  clip?: string;
}

const switcher = {
  open: false,
  // 既定は作業中もアーカイブも混ぜて探す。Tab で 作業中 → アーカイブ → すべて と絞り込む
  filter: "all" as SwitchFilter,
  query: "",
  selected: 0,
  items: [] as SwitchItem[],
  clips: [] as string[],
};

async function openSwitcher() {
  switcher.open = true;
  switcher.query = "";
  switcher.selected = 0;
  switcher.filter = "all";
  switcher.clips = (await guard(backend.clipboardHistory(10))) ?? [];
  renderSwitcher();
  $<HTMLInputElement>("#switch-input").focus();
}

function closeSwitcher(focusEditor = true) {
  switcher.open = false;
  $("#switcher").hidden = true;
  if (focusEditor) editor.focus();
}

function matches(q: string, ...texts: string[]) {
  const hay = texts.join("\n").toLowerCase();
  return q.split(/\s+/).filter(Boolean).every((t) => hay.includes(t.toLowerCase()));
}

function switchItems(): SwitchItem[] {
  const q = switcher.query;
  const items: SwitchItem[] = [];
  const toItem = (section: string) => (f: Fragment): SwitchItem => ({ section, fragment: f });
  const fits = (f: Fragment) => matches(q, f.displayTitle, renderLabels(f.body));
  if (switcher.filter !== "archived") {
    for (const c of switcher.clips.filter((c) => matches(q, c)).slice(0, 3)) {
      items.push({ section: "最近コピーしたもの", clip: c });
    }
    const active = ui.fragments.filter((f) => f.status === "active" && fits(f));
    items.push(...active.filter((f) => f.pinned).map(toItem("ピン留め")));
    items.push(...active.filter((f) => !f.pinned).sort((a, b) => b.updatedAt - a.updatedAt).map(toItem("作業中")));
  }
  if (switcher.filter !== "active") {
    items.push(
      ...ui.fragments
        .filter((f) => f.status === "archived" && fits(f))
        .sort((a, b) => (b.lastSentAt ?? b.updatedAt) - (a.lastSentAt ?? a.updatedAt))
        .map(toItem("アーカイブ")),
    );
  }
  return items;
}

function renderSwitcher() {
  const root = $("#switcher");
  root.hidden = !switcher.open;
  if (!switcher.open) return;
  switcher.items = switchItems();
  switcher.selected = Math.min(switcher.selected, Math.max(0, switcher.items.length - 1));
  const pills = $("#switch-pills");
  pills.replaceChildren(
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
          class: "switch-item" + (sel ? " selected" : "") + (it.clip ? " clip" : ""),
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
        it.fragment
          ? // 断片は横の一覧と同じ2段（1段目にタイトル、2段目に日時と本文の続き）
            [h("span", { class: "switch-main" + (isShort(it.fragment) ? " short" : " long") }, rowContent(it.fragment))]
          : [h("span", { class: "mono clip-text" }, it.clip!.replace(/\s+/g, " ").trim()), h("span", { class: "switch-action" }, "断片にする")],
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
  if (it.clip) {
    await newFragment(it.clip, true);
  } else if (it.fragment) {
    // 横の一覧も開いた断片の側（作業中／アーカイブ）に合わせる
    ui.filter = it.fragment.status;
    await selectFragment(it.fragment.id);
  }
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
    if (!e.repeat) {
      const it = switcher.items[switcher.selected];
      closeSwitcher(false);
      if (it?.fragment) send(e.shiftKey, it.fragment.id);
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

// ---- ワークスペースの設定 -------------------------------------------------------

function repoNameFromSource(source: string) {
  const s = source.trim().replace(/[\\/]+$/, "");
  const last = s.split(/[\\/:]/).pop() ?? s;
  return last.replace(/\.git$/, "") || "repo";
}

function formatRepos(ws: Workspace) {
  return ws.repos.map((r) => (r.name === repoNameFromSource(r.source) ? r.source : `${r.name} = ${r.source}`)).join("\n");
}

function parseRepos(text: string) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf(" = ");
      return i > 0 ? { name: l.slice(0, i).trim(), source: l.slice(i + 3).trim() } : { name: repoNameFromSource(l), source: l };
    });
}

let editingWs: Workspace | null = null;

function openSettings(ws: Workspace | null) {
  ui.wsMenuOpen = false;
  renderWsMenu();
  editingWs = ws ? structuredClone(ws) : { id: crypto.randomUUID(), name: "", repos: [], skillDirs: [] };
  fillSettings(editingWs, !ws);
  const dlg = $<HTMLDialogElement>("#settings");
  if (!dlg.open) dlg.showModal();
  $<HTMLInputElement>("#ws-name").focus();
}

function fillSettings(ws: Workspace, isNew: boolean) {
  $("#settings-title").textContent = isNew ? "新しいワークスペース" : "ワークスペースを編集";
  $<HTMLInputElement>("#ws-name").value = ws.name;
  $<HTMLTextAreaElement>("#ws-repos").value = formatRepos(ws);
  $<HTMLTextAreaElement>("#ws-skills").value = ws.skillDirs.join("\n");
  $("#ws-delete").hidden = isNew;
  const st = $("#ws-status");
  st.replaceChildren(
    ...ws.repos.map((r) => {
      const s = ui.app.repoStatus.find((x) => x.source === r.source);
      const label = !s ? "未取得" : s.state === "ready" ? ["取得済み（", timeEl(s.indexedAt ?? 0), "）"] : s.state === "error" ? `失敗：${s.message ?? ""}` : "取得中…";
      return h("li", {}, [h("span", { class: "mono" }, r.name), " ", h("span", { class: `muted state-${s?.state ?? "pending"}` }, label)]);
    }),
  );
}

async function saveSettings(e: Event) {
  e.preventDefault();
  if (!editingWs) return;
  const name = $<HTMLInputElement>("#ws-name").value.trim();
  if (!name) {
    toast("名前を入力してください", "error");
    return;
  }
  const ws: Workspace = {
    ...editingWs,
    name,
    repos: parseRepos($<HTMLTextAreaElement>("#ws-repos").value),
    skillDirs: $<HTMLTextAreaElement>("#ws-skills").value.split("\n").map((s) => s.trim()).filter(Boolean),
  };
  const saved = await guard(backend.saveWorkspace(ws));
  if (!saved) return;
  $<HTMLDialogElement>("#settings").close();
  ui.app = (await guard(backend.getState())) ?? ui.app;
  await switchWorkspace(saved.id);
  if (saved.repos.length) toast("リポジトリを取得しています。補完はしばらくすると使えます");
}

async function deleteWorkspace() {
  if (!editingWs || !confirm(`「${editingWs.name}」を削除しますか？断片は残ります。`)) return;
  await guard(backend.deleteWorkspace(editingWs.id));
  $<HTMLDialogElement>("#settings").close();
  ui.app = (await guard(backend.getState())) ?? ui.app;
  const next = ui.app.workspaces[0];
  if (next) await switchWorkspace(next.id);
  else {
    ui.app.currentWorkspaceId = null;
    await loadWorkspace();
  }
}

async function importWorkspace() {
  const path = await guard(backend.pickCodeWorkspace());
  if (!path) return;
  const imported = await guard(backend.importCodeWorkspace(path));
  if (!imported || !editingWs) return;
  const merged: Workspace = {
    ...editingWs,
    name: $<HTMLInputElement>("#ws-name").value.trim() || imported.name,
    repos: [...parseRepos($<HTMLTextAreaElement>("#ws-repos").value), ...imported.repos.filter((r) => !editingWs!.repos.some((x) => x.source === r.source))],
  };
  editingWs = merged;
  fillSettings(merged, $("#ws-delete").hidden === true);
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
  ui.wsMenuOpen = false;
  renderWsMenu();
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
  $<HTMLInputElement>("#update-check").checked = updateCheckOn;
  setDisplay(display);
  displaySaved = false;
  $<HTMLDialogElement>("#display").showModal();
  font.focus();
}

async function saveDisplay(e: Event) {
  e.preventDefault();
  const d = displayFromForm();
  const ghost = $<HTMLInputElement>("#ghost-on").checked;
  const updateCheck = $<HTMLInputElement>("#update-check").checked;
  const saved = await guard(
    Promise.all([
      backend.setUiSetting(UPDATE_CHECK_SETTING, updateCheck ? "on" : "off"),
      backend.setUiSetting(FONT_SETTING, d.editorFont ?? ""),
      backend.setUiSetting(FONT_SIZE_SETTING, d.editorFontSize ? String(d.editorFontSize) : ""),
      backend.setUiSetting(LINE_HEIGHT_SETTING, d.editorLineHeight ? String(d.editorLineHeight) : ""),
      backend.setUiSetting(GHOST_SETTING, ghost ? "on" : "off"),
    ]).then(() => true),
  );
  if (!saved) return;
  display = d;
  ghostOn = ghost;
  updateCheckOn = updateCheck;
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

// ---- 更新（docs/update.md） -----------------------------------------------------

// 起動時と 6 時間ごとに新しいバージョンを確かめるか（バックエンドが読む。off で確かめない）
const UPDATE_CHECK_SETTING = "update_check";
let updateCheckOn = true;
/** 入れられる新しいバージョン */
let updateAvailable: UpdateInfo | null = null;
/** 「あとで」を押したバージョン（このバージョンのあいだは出さない。トレイには出したまま） */
let updateDismissed: string | null = null;
let updateInstalling: string | null = null;

function renderUpdateBar() {
  const bar = $("#update-bar");
  const u = updateAvailable;
  if (updateInstalling) {
    bar.hidden = false;
    bar.replaceChildren(h("span", {}, `バージョン ${updateInstalling} を入れています。終わると起動し直します…`));
    return;
  }
  bar.hidden = !u || u.latest === updateDismissed;
  if (!u || bar.hidden) return;
  bar.replaceChildren(
    h("span", {}, `新しいバージョン ${u.latest} があります（今は ${u.current}）`),
    h("button", { type: "button", id: "update-install", class: "primary", onclick: installUpdate }, u.asset ? "更新して再起動" : "ダウンロードのページを開く"),
    h("button", { type: "button", id: "update-later", onclick: () => { updateDismissed = u.latest; renderUpdateBar(); editor.focus(); } }, "あとで"),
  );
}

function onUpdateAvailable(u: UpdateInfo) {
  updateAvailable = u;
  renderUpdateBar();
}

async function checkUpdate() {
  closeWsMenu();
  toast("更新を確かめています");
  const st = await guard(backend.checkUpdate());
  if (!st) return;
  updateAvailable = st.available;
  if (st.available) {
    // 自分で確かめたときは「あとで」にしたものも出す
    updateDismissed = null;
    renderUpdateBar();
  } else {
    renderUpdateBar();
    toast(`バージョン ${st.current} が最新です`);
  }
}

async function installUpdate() {
  const u = updateAvailable;
  if (!u) return;
  await flushSave();
  if (u.asset) {
    updateInstalling = u.latest;
    renderUpdateBar();
  }
  // うまくいけばアプリが終了するので戻ってこない。戻ったら失敗か、ページを開いただけ
  await guard(backend.installUpdate());
  updateInstalling = null;
  renderUpdateBar();
}

async function loadUpdate() {
  const [setting, st] = await Promise.all([
    backend.getUiSetting(UPDATE_CHECK_SETTING).catch(() => null),
    backend.updateStatus().catch(() => null),
  ]);
  updateCheckOn = setting !== "off";
  updateAvailable = st?.available ?? null;
  if (st?.installing && st.available) updateInstalling = st.available.latest;
  renderUpdateBar();
}

// ---- データの書き出しと読み込み ---------------------------------------------------

function closeWsMenu() {
  ui.wsMenuOpen = false;
  renderWsMenu();
}

async function exportData() {
  closeWsMenu();
  await flushSave();
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const path = await guard(backend.pickExportPath(`prompt-drafter-${stamp}.json`));
  if (!path) return;
  const n = await guard(backend.exportData(path));
  if (n !== undefined) toast(`断片 ${n} 件とワークスペースを書き出しました`);
}

async function importData() {
  closeWsMenu();
  await flushSave();
  const path = await guard(backend.pickImportPath());
  if (!path) return;
  const sum = await guard(backend.importData(path));
  if (!sum) return;
  ui.app = (await guard(backend.getState())) ?? ui.app;
  if (!ui.app.currentWorkspaceId && ui.app.workspaces[0]) {
    await guard(backend.setCurrentWorkspace(ui.app.workspaces[0].id));
    ui.app.currentWorkspaceId = ui.app.workspaces[0].id;
  }
  await loadWorkspace();
  const parts = [
    sum.fragmentsAdded && `断片 ${sum.fragmentsAdded} 件を追加`,
    sum.fragmentsUpdated && `${sum.fragmentsUpdated} 件を更新`,
    sum.attachmentsAdded && `画像 ${sum.attachmentsAdded} 枚を取り込み`,
    sum.workspacesAdded && `ワークスペース ${sum.workspacesAdded} 件を追加`,
  ].filter(Boolean);
  toast(parts.length ? `${parts.join("、")}しました` : "新しいデータはありませんでした");
  if (sum.workspacesAdded) toast("リポジトリのパスがこの PC と違う場合は、ワークスペースを編集して直してください");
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
    // 押し続けたときのキーリピートでは送らない
    if (!e.repeat) send(e.shiftKey);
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
    if (ui.wsMenuOpen || ui.sendMenuOpen) {
      ui.wsMenuOpen = ui.sendMenuOpen = false;
      render();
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
      <div class="ws-wrap">
        <button id="ws-button" class="ws-button" type="button" aria-haspopup="menu"></button>
        <div id="ws-menu" class="menu" role="menu" hidden></div>
      </div>
      <span id="repo-chips" class="repo-chips" data-tauri-drag-region></span>
      <div class="drag-spacer" data-tauri-drag-region></div>
      <button id="pin-button" class="icon-button" type="button"></button>
      <button id="archive-button" class="icon-button" type="button" aria-label="アーカイブ" title="アーカイブ"></button>
      <button id="wrap-button" class="icon-button" type="button" aria-label="折り返し（Alt+Z）" title="折り返し（Alt+Z）">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M3 12h15a3 3 0 0 1 0 6h-4M16 16l-2 2 2 2M3 18h7"></path></svg>
      </button>
      <button id="expand-button" class="icon-button" type="button">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"></path></svg>
      </button>
    </header>
    <div id="update-bar" class="banner update-bar" role="status" hidden></div>
    <div id="main">
      <nav id="nav" aria-label="断片の一覧"></nav>
      <section id="pane">
        <div id="banner" class="banner" hidden></div>
        <div id="attachments" class="attachments" aria-label="添付した画像" hidden></div>
        <div id="editor"></div>
        <div class="pane-float">
          <span class="send-wrap">
            <button id="send-main" class="send-main" type="button"></button>
            <button id="send-more" class="send-more" type="button" aria-label="送信オプション" aria-haspopup="menu">▾</button>
            <div id="send-menu" class="menu up" role="menu" hidden>
              <button class="menu-item" role="menuitem" id="send-archive" type="button"><span>送信してアーカイブ</span><kbd>Ctrl+Enter</kbd></button>
              <button class="menu-item" role="menuitem" id="send-keep" type="button"><span>残して送信</span><kbd>Ctrl+Shift+Enter</kbd></button>
            </div>
          </span>
        </div>
      </section>
    </div>
    <div id="switcher" class="switcher" hidden>
      <div class="switch-backdrop"></div>
      <div class="switch-panel" role="dialog" aria-label="断片を切り替え">
        <label class="switch-search">
          <input id="switch-input" type="text" placeholder="断片を検索…" aria-label="断片を検索" autocomplete="off" />
          <span id="switch-pills" class="pills"></span>
        </label>
        <div id="switch-list" class="switch-list" role="listbox"></div>
        <div class="at-foot"><span>Enter 開く</span><span>Ctrl+Enter そのまま送信</span><span>Ctrl+N 新規</span><span>Tab フィルタ</span></div>
      </div>
    </div>
    <dialog id="settings">
      <form id="settings-form" method="dialog">
        <h2 id="settings-title"></h2>
        <label>名前<input id="ws-name" type="text" required /></label>
        <label>リポジトリ<span class="hint">1行に1つ。ローカルのパスか URL。「名前 = パス」で表示名を変えられます</span>
          <textarea id="ws-repos" rows="5" spellcheck="false" placeholder="C:\\src\\api&#10;https://github.com/acme/web.git"></textarea></label>
        <ul id="ws-status" class="ws-status"></ul>
        <label>追加のスキルディレクトリ<span class="hint">~/.claude と ~/.cursor の skills・commands は常に読みます</span>
          <textarea id="ws-skills" rows="2" spellcheck="false"></textarea></label>
        <div class="dialog-actions">
          <button id="ws-import" type="button">.code-workspace から取り込む</button>
          <span class="spacer"></span>
          <button id="ws-delete" type="button" class="danger">削除</button>
          <button id="ws-cancel" type="button">キャンセル</button>
          <button type="submit" class="primary">保存</button>
        </div>
      </form>
    </dialog>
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
@ で参照を挿入 · auth.ts 0O 1lI</div>
        <label class="check"><span><input id="ghost-on" type="checkbox" /> 入力中に、過去の入力から続きの候補を出す</span>
          <span class="hint">断片の本文とクリップボード履歴から探します。Tab で確定、Ctrl+→ で 1 語ずつ確定。一覧は Ctrl+Space（または Ctrl+J）</span></label>
        <label class="check"><span><input id="update-check" type="checkbox" /> 新しいバージョンを自動で確かめる</span>
          <span class="hint">起動したときと 6 時間ごとに GitHub のリリースを見ます。入れるのは「更新して再起動」を押したときだけです</span></label>
        <div class="dialog-actions">
          <span class="spacer"></span>
          <button id="display-cancel" type="button">キャンセル</button>
          <button type="submit" class="primary">保存</button>
        </div>
      </form>
    </dialog>
    <dialog id="send-confirm">
      <form method="dialog">
        <h2>続きだけを送ることができません</h2>
        <p id="confirm-message" class="confirm-message"></p>
        <p id="confirm-hint" class="hint"></p>
        <div class="dialog-actions">
          <span class="spacer"></span>
          <button id="confirm-cancel" type="button">やめる</button>
          <button id="confirm-copy" type="button">クリップボードにコピー</button>
          <button id="confirm-replace" type="button" class="primary">全体を置き換えて送る</button>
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
  $("#pin-button").append(pinSvg(16));
  $("#archive-button").append(archiveSvg(16));
}

function wire() {
  $("#list-toggle").onclick = () => {
    ui.listHidden = !ui.listHidden;
    render();
  };
  $("#ws-button").onclick = () => {
    ui.wsMenuOpen = !ui.wsMenuOpen;
    renderWsMenu();
  };
  $("#pin-button").onclick = () => togglePin();
  $("#archive-button").onclick = () => ui.currentId && archive(ui.currentId);
  $("#wrap-button").onclick = () => {
    toggleWrap();
    editor.focus();
  };
  $("#expand-button").onclick = async () => {
    ui.expanded = !ui.expanded;
    document.body.classList.toggle("expanded", ui.expanded);
    await guard(backend.setExpanded(ui.expanded));
    renderHeader();
  };
  $("#send-main").onclick = () => send(false);
  $("#send-more").onclick = () => {
    ui.sendMenuOpen = !ui.sendMenuOpen;
    renderSend();
  };
  $("#send-archive").onclick = () => send(false);
  $("#send-keep").onclick = () => send(true);
  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node;
    if (ui.wsMenuOpen && !$(".ws-wrap").contains(t)) {
      ui.wsMenuOpen = false;
      renderWsMenu();
    }
    if (ui.sendMenuOpen && !$(".send-wrap").contains(t)) {
      ui.sendMenuOpen = false;
      renderSend();
    }
  });
  const sw = $<HTMLInputElement>("#switch-input");
  sw.addEventListener("input", () => {
    switcher.query = sw.value;
    switcher.selected = 0;
    renderSwitcher();
  });
  $(".switch-backdrop").onclick = () => closeSwitcher();
  $("#settings-form").addEventListener("submit", saveSettings);
  $("#ws-cancel").onclick = () => $<HTMLDialogElement>("#settings").close();
  $("#ws-delete").onclick = deleteWorkspace;
  $("#ws-import").onclick = importWorkspace;
  $("#display-form").addEventListener("submit", saveDisplay);
  $("#display-cancel").onclick = () => $<HTMLDialogElement>("#display").close();
  $("#display").addEventListener("close", onDisplayClosed);
  $("#confirm-replace").onclick = () => closeSendConfirm("replaceAll");
  $("#confirm-copy").onclick = () => closeSendConfirm("copy");
  $("#confirm-cancel").onclick = () => closeSendConfirm(null);
  // Esc。close イベントは後から届くので（次の Ctrl+Enter で開き直したダイアログを閉じてしまう）、cancel で閉じる
  $("#send-confirm").addEventListener("cancel", (e) => {
    e.preventDefault();
    closeSendConfirm(null);
  });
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

async function onSummoned(s: AppState, input: CallerInput | null) {
  const wsChanged = s.currentWorkspaceId !== ui.app.currentWorkspaceId;
  ui.app = s;
  loadClips();
  if (switcher.open) closeSwitcher(false);
  if (dialogOpen()) return render();
  if (wsChanged) await loadWorkspace();
  if (input) await openCallerInput(input);
  else if (!wsChanged) {
    render();
    editor.focus();
  }
}

function onIndexUpdated(st: RepoStatus[]) {
  ui.app.repoStatus = st;
  renderHeader();
  const failed = st.filter((s) => s.state === "error");
  if (failed.length) console.warn("取得に失敗したリポジトリ", failed);
}

async function main() {
  shell();
  backend = await createBackend();
  display = await loadDisplay();
  await Promise.all([loadSuggestSettings(), loadWrap()]);
  applyDisplay(display);
  document.body.classList.toggle("in-browser", !inTauri);
  editor = createEditor($("#editor"), {
    backend,
    workspaceId: () => ui.app.currentWorkspaceId,
    onChange: scheduleSave,
    onSaveAsFragment: (body) => newFragment(body, false),
    syncing,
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
  backend.onIndexUpdated(onIndexUpdated);
  backend.onUpdateAvailable(onUpdateAvailable);
  backend.onUpdateInstalling((version) => {
    updateInstalling = version;
    renderUpdateBar();
  });
  await loadUpdate();
  ui.app = await backend.getState();
  await loadWorkspace();
  await loadClips();
  if (!ui.app.workspaces.length) openSettings(null);
}

main();
