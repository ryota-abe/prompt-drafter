// Chromium（WebView2 と同じ系統）での速さ。Playwright が要る：node docs/phrase-study/perf.cjs
const fs = require("fs");
const { chromium } = require("playwright");
const src = fs.readFileSync(__dirname + "/phrase.mjs", "utf8").replace(/^export /gm, "");
const corpus = fs.readFileSync(__dirname + "/corpus.mjs", "utf8");
const lines = [...corpus.matchAll(/^[^/\n`][^\n`]*\|[^\n`]*$/gm)].map((m) => m[0].replaceAll("|", ""));
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const r = await p.evaluate(({ src, lines }) => {
    const { icu, heuristic } = new Function(src + "; return { icu, heuristic };")();
    // 1MB ほどの本文（行を混ぜ合わせて同じ行ばかりにならないようにする）
    const big = [];
    let n = 0, i = 0;
    while (n < 1_000_000) { const l = lines[i % lines.length] + lines[(i * 7 + 3) % lines.length]; big.push(l); n += l.length * 2; i++; }
    const t = (fn) => { const s = performance.now(); for (const l of big) fn(l); return performance.now() - s; };
    t(icu); // 温める
    const one = lines[0];
    const s = performance.now(); for (let k = 0; k < 1000; k++) icu(one); const per = (performance.now() - s) / 1000;
    return { lines: big.length, chars: big.reduce((a, l) => a + l.length, 0), icu: t(icu), heuristic: t(heuristic), perLineMs: per };
  }, { src, lines });
  console.log(r);
  await b.close();
})();
