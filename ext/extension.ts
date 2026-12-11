// VS Code 拡張の本体：画面（Webview）のタブ、画面からの呼び出し、ステータスバー、フォルダーの見張り。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { type Fragment, type Status, textToCopy } from "../ui/src/memo";
import { MemoStore, memoFolder } from "./store";

const VIEW_TYPE = "promptMemo.main";
const TITLE = "プロンプトメモ";

/** 画面からの呼び出し */
interface CallMessage {
  kind: "call";
  id: number;
  method: string;
  args: unknown[];
}

let store: MemoStore;
let panel: vscode.WebviewPanel | undefined;
let statusItem: vscode.StatusBarItem;
let watcher: vscode.FileSystemWatcher | undefined;
/** 見張っているフォルダー */
let watchedDir: string | undefined;
let changeTimer: NodeJS.Timeout | undefined;
let context: vscode.ExtensionContext;

function currentFolder() {
  return memoFolder(vscode.workspace.getConfiguration("promptMemo").get<string>("folder"));
}

export function activate(ctx: vscode.ExtensionContext) {
  context = ctx;
  store = new MemoStore(currentFolder());

  statusItem = vscode.window.createStatusBarItem("promptMemo.count", vscode.StatusBarAlignment.Right, 100);
  statusItem.name = TITLE;
  statusItem.command = "promptMemo.open";
  ctx.subscriptions.push(statusItem);
  updateStatus();
  statusItem.show();
  watchFolder();

  ctx.subscriptions.push(
    vscode.commands.registerCommand("promptMemo.open", openPanel),
    vscode.commands.registerCommand("promptMemo.openFolder", openFolder),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(p: vscode.WebviewPanel) {
        // 前の版で開いたタブは、隠れると画面を捨てる設定のまま戻ってくる（この設定はあとから変えられない）。
        // 作り直して、次からはタブに戻ってもすぐ出るようにする
        if (!p.options.retainContextWhenHidden) {
          const column = p.viewColumn ?? vscode.ViewColumn.Active;
          p.dispose();
          setupPanel(createPanel(column));
          return;
        }
        setupPanel(p);
      },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("promptMemo.folder")) return;
      store = new MemoStore(currentFolder());
      watchFolder();
      updateStatus();
      notifyChanged();
    }),
    { dispose: () => watcher?.dispose() },
  );

  // 統合テスト（test/vscode）から使う
  return {
    get store() {
      return store;
    },
    get panel() {
      return panel;
    },
    /** 画面から受けた呼び出しの名前（古い順） */
    calls,
    /** 画面からの呼び出しと同じものを実行する */
    call: (method: string, ...args: unknown[]) => (methods[method] as (...a: unknown[]) => unknown)(...args),
  };
}

export function deactivate() {}

function openPanel() {
  if (panel) {
    panel.reveal();
    return;
  }
  setupPanel(createPanel(vscode.ViewColumn.Active));
}

function createPanel(column: vscode.ViewColumn) {
  return vscode.window.createWebviewPanel(VIEW_TYPE, TITLE, column, {
    // ほかのタブから戻るたびに画面を一から作り直さない（スクリプトと CodeMirror の読み込み、
    // 画面の設定と断片の一覧の取り直しで、表示が遅れる）。保存待ちの入力も捨てずに済む
    retainContextWhenHidden: true,
  });
}

/** 保存先のフォルダーをエクスプローラーで開く。
 *  openExternal は file: の URL を百分率符号のまま渡すので、日本語を含むパスを Windows が見つけられない（0x2）。
 *  VS Code の「エクスプローラーで表示」と同じ revealFileInOS を使い、パスのまま渡す。
 *  フォルダーそのものを渡すと親のフォルダーが開くので、中に断片があれば最新のものを選んだ状態で開く。 */
async function openFolder() {
  store.ensureDir();
  watchFolder();
  const newest = store.list()[0];
  const target = newest ? path.join(store.dir, `${newest.id}.md`) : store.dir;
  await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target));
}

function setupPanel(p: vscode.WebviewPanel) {
  panel = p;
  const root = vscode.Uri.joinPath(context.extensionUri, "dist", "webview");
  p.webview.options = { enableScripts: true, localResourceRoots: [root] };
  p.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.svg");
  p.webview.html = html(p.webview, root);
  p.webview.onDidReceiveMessage((m: CallMessage) => {
    if (m?.kind === "call") reply(p, m);
  });
  p.onDidDispose(() => {
    if (panel === p) panel = undefined;
  });
  store.ensureDir();
  watchFolder();
}

function html(webview: vscode.Webview, root: vscode.Uri): string {
  const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join("");
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, "assets", name)).toString();
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data: blob:`,
    // CodeMirror が style 要素を差し込むので inline を許す
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
  ].join("; ");
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${asset("index.css")}" />
    <title>${TITLE}</title>
  </head>
  <body class="in-vscode">
    <script type="module" nonce="${nonce}" src="${asset("index.js")}"></script>
  </body>
</html>`;
}

// ---- 画面からの呼び出し ---------------------------------------------------------

const methods: Record<string, (...args: never[]) => unknown> = {
  listFragments: () => store.list(),
  createFragment: (body: string) => {
    const f = store.create(body);
    watchFolder();
    return f;
  },
  updateBody: (id: string, body: string) => store.updateBody(id, body),
  setStatus: (id: string, status: Status) => store.setStatus(id, status),
  setTags: (id: string, tags: string[]) => store.setTags(id, tags),
  deleteFragment: (id: string) => store.delete(id),
  // 使う人が消すときは OS のゴミ箱に移す（間違えて消しても戻せるように）
  trashFragment: (id: string) =>
    store.remove(id, (p) => Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true }))),
  copyFragment: async (id: string) => {
    const text = textToCopy(store.get(id).body);
    if (!text) throw new Error("本文が空です");
    await vscode.env.clipboard.writeText(text);
  },
  addAttachment: (id: string, data: string) => store.addAttachment(id, Buffer.from(data, "base64")),
  removeAttachment: (id: string) => store.removeAttachment(id),
  attachmentData: (id: string) => {
    const { mime, data } = store.attachmentData(id);
    return `data:${mime};base64,${data.toString("base64")}`;
  },
  getUiSetting: (key: string) => context.globalState.get<string>(`ui.${key}`) ?? null,
  setUiSetting: (key: string, value: string) => context.globalState.update(`ui.${key}`, value),
  openFolder: () => openFolder(),
};

/** 断片を変える呼び出し（ステータスバーの件数を数え直す） */
const MUTATING = new Set(["createFragment", "setStatus", "deleteFragment", "trashFragment", "updateBody"]);

/** 画面から受けた呼び出し（統合テストで画面が動いたことを確かめるため。最新の 100 件） */
const calls: string[] = [];

async function reply(p: vscode.WebviewPanel, m: CallMessage) {
  calls.push(m.method);
  if (calls.length > 100) calls.shift();
  try {
    const fn = methods[m.method] as ((...a: unknown[]) => unknown) | undefined;
    if (!fn) throw new Error(`知らない呼び出しです: ${m.method}`);
    const value = await fn(...(m.args ?? []));
    p.webview.postMessage({ kind: "reply", id: m.id, ok: true, value: value ?? null });
    if (MUTATING.has(m.method)) updateStatus();
  } catch (e) {
    p.webview.postMessage({ kind: "reply", id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

// ---- ステータスバーとフォルダーの見張り ---------------------------------------------

function updateStatus() {
  let list: Fragment[] = [];
  try {
    list = store.list();
  } catch {
    // フォルダーを読めないときは 0 件として出す
  }
  const active = list.filter((f) => f.status === "active" && (f.body.trim() || f.attachments.length)).length;
  statusItem.text = `$(note) ${active}`;
  statusItem.tooltip = `${TITLE}：作業中 ${active} 件（クリックで開く）`;
}

function notifyChanged() {
  panel?.webview.postMessage({ kind: "event", name: "changed" });
}

/** ほかのエディタでファイルを書き換えたら、一覧と件数を読み直す */
function watchFolder() {
  const dir = store.dir;
  if (watcher && watchedDir === dir) return;
  watcher?.dispose();
  watcher = undefined;
  watchedDir = undefined;
  // まだフォルダーがなければ、作ったときに見張り始める
  if (!fs.existsSync(dir)) return;
  const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), "**/*"));
  watchedDir = dir;
  const on = (uri: vscode.Uri) => {
    if (store.isOwnWrite(uri.fsPath)) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      updateStatus();
      notifyChanged();
    }, 300);
  };
  w.onDidCreate(on);
  w.onDidChange(on);
  w.onDidDelete(on);
  watcher = w;
}
