// VS Code の中で動くテスト（test/vscode/run.mjs から起動する）。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`待っても ${what} にならない`);
    await sleep(100);
  }
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let api;
const dir = process.env.MEMO_TEST_DIR;

test("拡張が起動し、保存先の設定に従う", async () => {
  const ext = vscode.extensions.getExtension("local.prompt-memo");
  assert.ok(ext, "拡張が見つからない");
  api = await ext.activate();
  await vscode.workspace.getConfiguration("promptMemo").update("folder", dir, vscode.ConfigurationTarget.Global);
  await until("保存先が変わる", () => api.store.dir === dir);
});

test("コマンドでタブを開くと、画面が読み込まれて断片の一覧を取りに来る", async () => {
  api.store.ensureDir();
  api.store.create("統合テストの断片\n本文");
  await vscode.commands.executeCommand("promptMemo.open");
  await until("タブが開く", () =>
    vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes("promptMemo.main"))),
  );
  // 画面のスクリプトが CSP の下で動き、拡張とやりとりできている
  await until("画面から listFragments が届く", () => api.calls.includes("listFragments"));
  // ほかのタブから戻ったときに画面を作り直さない
  assert.equal(api.panel.options.retainContextWhenHidden, true);
  // もう一度開いてもタブは増えない
  await vscode.commands.executeCommand("promptMemo.open");
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview);
  assert.equal(tabs.length, 1);
});

test("本文をクリップボードにコピーする（先頭の欄は含めない）", async () => {
  const f = api.store.list().find((x) => x.displayTitle === "統合テストの断片");
  await api.call("setTags", f.id, ["あとで"]);
  await api.call("copyFragment", f.id);
  assert.equal(await vscode.env.clipboard.readText(), "統合テストの断片\n本文");
  assert.ok(fs.readFileSync(path.join(dir, `${f.id}.md`), "utf8").startsWith('---\ntags: ["あとで"]\n---\n'));
});

test("画面から作った断片がファイルになる", async () => {
  const f = await api.call("createFragment", "画面から作った");
  assert.equal(fs.readFileSync(path.join(dir, `${f.id}.md`), "utf8"), "画面から作った");
  await api.call("deleteFragment", f.id);
  assert.equal(fs.existsSync(path.join(dir, `${f.id}.md`)), false);
});

test("使う人が消した断片はゴミ箱に移す（移せなければそのまま消す）", async () => {
  const f = await api.call("createFragment", "要らない断片");
  const trashed = await api.call("trashFragment", f.id);
  // xvfb の下ではゴミ箱が使えないこともある。どちらでもファイルは保存先から消える
  assert.equal(typeof trashed, "boolean");
  assert.equal(fs.existsSync(path.join(dir, `${f.id}.md`)), false);
});

test("保存先のフォルダーを開くコマンドが失敗しない", async () => {
  // xvfb の下ではファイルマネージャーが開かなくてもよい。コマンドが例外を出さないことだけを見る
  await vscode.commands.executeCommand("promptMemo.openFolder");
});

exports.run = async function run() {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`ok   ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${t.name}\n     ${String(e && e.stack ? e.stack : e).split("\n").join("\n     ")}`);
      break;
    }
  }
  if (failed) throw new Error(`${failed} 件失敗`);
};
