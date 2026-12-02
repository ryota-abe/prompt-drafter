import * as C from "./corpus.mjs";
import { baseline, heuristic, icu, score } from "./phrase.mjs";

const set = C[process.argv[2] ?? "dev"];
const verbose = process.argv.includes("-v");
for (const [name, fn] of [["M0 今の実装（文字種）", baseline], ["A 文字種＋規則", heuristic], ["B ICU＋規則", icu]]) {
  const r = score(set, fn);
  console.log(`${name.padEnd(16)} P=${r.P.toFixed(3)} R=${r.R.toFixed(3)} F=${r.F.toFixed(3)} 文が全部正しい=${(r.exact * 100).toFixed(0)}%`);
  if (verbose && name[0] !== "M") for (const e of r.errs) console.log("   ", e);
}
