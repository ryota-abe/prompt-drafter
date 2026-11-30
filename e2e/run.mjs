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

await test("データを書き出し、別の PC で書いた断片を読み込む", async (page) => {
  await page.click("#ws-button");
  await page.click("#export-data");
  await page.waitForSelector(".toast", { hasText: "書き出しました" });
  const files = await page.evaluate(() => window.__mockFiles);
  const [name] = Object.keys(files);
  assert.match(name, /^prompt-drafter-\d{8}\.json$/);
  const data = JSON.parse(files[name]);
  assert.equal(data.format, "prompt-drafter-export");
  assert.equal(data.workspaces[0].name, "決済リニューアル");
  assert.ok(data.fragments.some((f) => f.title === "決済Webhookの再送設計"));

  // 別の PC で断片を1つ足したファイルにする
  const t = Date.now();
  data.fragments.push({ ...data.fragments[0], id: "from-other-pc", title: "別の PC で書いた断片", body: "向こうで書いた", pinned: false, status: "active", createdAt: t, updatedAt: t });
  await page.evaluate(([n, text]) => (window.__mockFiles[n] = text), [name, JSON.stringify(data)]);

  const before = await page.locator("#nav .row").count();
  await page.click("#ws-button");
  await page.click("#import-data");
  await page.waitForSelector(".toast", { hasText: "断片 1 件を追加しました" });
  assert.equal(await page.locator("#nav .row").count(), before + 1);
  assert.equal(await page.locator("#nav .row", { hasText: "別の PC で書いた断片" }).count(), 1);

  // もう一度読み込んでも増えない
  await page.click("#ws-button");
  await page.click("#import-data");
  await page.waitForSelector(".toast", { hasText: "新しいデータはありませんでした" });
  assert.equal(await page.locator("#nav .row").count(), before + 1);
});

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
