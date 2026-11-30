// ブラウザ（モックのバックエンド）で UI の主な操作を確かめる。
//   npm run e2e
// Playwright は devDependencies に入れていない。グローバルに入っているもの
// （NODE_PATH）か、`npm i -D playwright` したものを使う。

import { createRequire } from "node:module";
import { createServer } from "vite";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const roots = [import.meta.url, ...(process.env.NODE_PATH ?? "").split(":").filter(Boolean).map((p) => p + "/")];
  for (const r of roots) {
    try {
      return createRequire(r)("playwright");
    } catch {}
  }
  return require("playwright");
}
const { chromium } = loadPlaywright();

const server = await createServer({ configFile: "vite.config.ts", server: { port: 1421, strictPort: false } });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();
let failed = 0;

async function test(name, fn) {
  const page = await browser.newPage({ viewport: { width: 640, height: 420 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(url);
    await page.waitForSelector(".cm-content");
    await page.waitForTimeout(150);
    await fn(page);
    assert.deepEqual(errors, []);
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`);
  } finally {
    await page.close();
  }
}

const doc = (page) => page.evaluate(() => document.querySelector(".cm-content").innerText);

await test("@c でコミットを検索してチップを挿入する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@c 冪等");
  await page.waitForSelector(".at-item");
  const labels = await page.$$eval(".at-item .at-label", (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels, ["9f8e7d6"]);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.ok((await doc(page)).includes("ただし 9f8e7d6"));
  assert.equal(await page.locator(".cm-content .chip", { hasText: "9f8e7d6" }).count(), 1);
});

await test("Tab で種類を切り替え、Esc で閉じる", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@");
  await page.waitForSelector(".at-tab.on");
  assert.equal(await page.textContent(".at-tab.on"), "すべて");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelector(".at-tab.on")?.textContent === "b ブランチ");
  assert.ok((await doc(page)).endsWith("@b "));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  // 閉じても文字はそのまま
  assert.ok((await doc(page)).endsWith("@b "));
});

await test("Shift+Enter で挿入と同時に断片として保存する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@b login");
  await page.waitForSelector(".at-item");
  const before = await page.locator("#nav .row").count();
  await page.keyboard.press("Shift+Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n + 1, before);
  assert.ok((await doc(page)).includes("feature/login"));
});

await test("Ctrl+Enter で送信してアーカイブし、次の断片を開く", async (page) => {
  const title = await page.inputValue("#title-input");
  assert.equal(title, "auth.ts のトークン更新を修正");
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast");
  const sent = await page.evaluate(() => window.__mockSent);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.startsWith("auth.ts の refreshToken を feature/login"));
  assert.equal(sent[0].keep, false);
  assert.notEqual(await page.inputValue("#title-input"), title);
  assert.ok((await page.textContent(".nav-filter")).includes("アーカイブ 4"));
});

await test("Ctrl+Shift+Enter は残して送信する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForSelector(".toast");
  const sent = await page.evaluate(() => window.__mockSent);
  assert.equal(sent[0].keep, true);
  assert.ok((await page.textContent(".nav-filter")).includes("アーカイブ 3"));
});

await test("一覧のチェックでアーカイブする", async (page) => {
  const rows = page.locator("#nav .row input[type=checkbox]");
  const n = await rows.count();
  await rows.nth(1).click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row input[type=checkbox]").length === n - 1, n);
});

await test("Ctrl+P で断片を検索して開く", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector("#switch-input:focus");
  await page.keyboard.type("Webhook");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.equal(await page.inputValue("#title-input"), "決済Webhookの再送設計");
});

await test("Ctrl+P の「最近コピーしたもの」から断片を作る", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector(".switch-item.clip");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.ok((await doc(page)).startsWith("TypeError"));
});

await test("Ctrl+Shift+S で選択範囲を新しい断片にする", async (page) => {
  await page.click(".cm-content");
  const before = await page.locator("#nav .row").count();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+Shift+S");
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n + 1, before);
});

await test("タイトルは Enter で提案を確定できる", async (page) => {
  await page.click(".nav-head .icon-button");
  await page.keyboard.type("新しいプロンプトの1行目\n2行目");
  await page.waitForTimeout(400);
  assert.equal(await page.getAttribute("#title-input", "placeholder"), "新しいプロンプトの1行目");
  await page.click("#title-input");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  assert.equal(await page.inputValue("#title-input"), "新しいプロンプトの1行目");
});

await test("Ctrl+B で一覧を隠す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), false);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), true);
});

// ---- Vim ----

const vimMode = (page) => page.textContent("#vim-toggle");
const hidden = (page) => page.evaluate(() => window.__mockHidden);

async function vimOn(page) {
  await page.click("#vim-toggle");
  await page.waitForFunction(() => document.querySelector("#vim-toggle")?.textContent === "NORMAL");
  await page.click(".cm-content");
}

await test("Vim：フッターで切り替え、設定は再読み込み後も残る", async (page) => {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector(".cm-content");
  assert.equal(await vimMode(page), "Vim");
  await vimOn(page);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#vim-toggle")?.textContent === "NORMAL");
  await page.click("#vim-toggle");
  assert.equal(await vimMode(page), "Vim");
  await page.reload();
  await page.waitForSelector(".cm-content");
  await page.waitForTimeout(100);
  assert.equal(await vimMode(page), "Vim");
});

await test("Vim：挿入モードの Esc はノーマルへ戻り、ノーマルの Esc で小窓を隠す", async (page) => {
  await vimOn(page);
  await page.keyboard.press("G");
  await page.keyboard.press("o");
  assert.equal(await vimMode(page), "INSERT");
  await page.keyboard.type("追記した行");
  await page.keyboard.press("Escape");
  assert.equal(await vimMode(page), "NORMAL");
  assert.equal(await hidden(page), 0);
  assert.ok((await doc(page)).endsWith("追記した行"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.__mockHidden === 1);
});

await test("Vim：ビジュアルモードと入力途中のコマンドでも Esc で隠さない", async (page) => {
  await vimOn(page);
  await page.keyboard.press("v");
  assert.equal(await vimMode(page), "VISUAL");
  await page.keyboard.press("Escape");
  assert.equal(await vimMode(page), "NORMAL");
  await page.keyboard.press("d");
  await page.keyboard.press("Escape");
  await page.keyboard.press(":");
  await page.waitForSelector(".cm-vim-panel input");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(50);
  assert.equal(await hidden(page), 0);
});

await test("Vim：dd で行を消し、u で戻す", async (page) => {
  await vimOn(page);
  const before = await doc(page);
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await page.keyboard.press("d");
  await page.keyboard.press("d");
  assert.notEqual(await doc(page), before);
  await page.keyboard.press("u");
  assert.equal(await doc(page), before);
});

await test("Vim：@ 補完は挿入モードで出て、Esc 1回で候補を閉じてノーマルへ戻る", async (page) => {
  await vimOn(page);
  await page.keyboard.press("G");
  await page.keyboard.press("A");
  await page.keyboard.type(" @c 冪等");
  await page.waitForSelector(".at-item");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.equal(await vimMode(page), "NORMAL");
  assert.equal(await hidden(page), 0);
  // ノーマルモードでカーソルを動かしても候補は出ない
  await page.keyboard.press("h");
  await page.waitForTimeout(100);
  assert.equal(await page.isVisible(".at-popup"), false);
  // 挿入モードで補完を確定する
  await page.keyboard.press("A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("等");
  await page.waitForSelector(".at-item");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.equal(await page.locator(".cm-content .chip", { hasText: "9f8e7d6" }).count(), 1);
  assert.equal(await vimMode(page), "INSERT");
});

await test("Vim：アプリのショートカット（Ctrl+B、Ctrl+Enter）が優先される", async (page) => {
  await vimOn(page);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), false);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), true);
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => window.__mockSent.length === 1);
});

await test("Vim：:w で保存、:q で小窓を隠す", async (page) => {
  await vimOn(page);
  await page.keyboard.type(":w");
  await page.keyboard.press("Enter");
  await page.locator(".toast", { hasText: "保存しました" }).waitFor();
  await page.keyboard.type(":q");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__mockHidden === 1);
});

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
