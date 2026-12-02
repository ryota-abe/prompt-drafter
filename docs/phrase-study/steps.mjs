import * as C from "./corpus.mjs";
import { baseline, icu, gold } from "./phrase.mjs";
const all = [...C.dev, ...C.test, ...C.test2].map((l) => gold(l).text);
// 行全体を Ctrl+→ で確定するときの回数（区切りの数＋1）
const avg = (fn) => all.reduce((n, t) => n + fn(t).length + 1, 0) / all.length;
console.log(`行数 ${all.length}  平均の長さ ${(all.reduce((n, t) => n + t.length, 0) / all.length).toFixed(1)} 文字`);
console.log(`Ctrl+→ の回数  今の実装 ${avg(baseline).toFixed(1)}  文節 ${avg(icu).toFixed(1)}`);
