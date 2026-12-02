import { baseline, icu, show } from "./phrase.mjs";
for (const t of ["PRのレビューコメントを確認して修正してください", "src/main.tsの初期化処理を別の関数に切り出したい",
  "fix the flaky test in e2e/run.mjs", "Claude Codeで動作確認までお願いします", "まずは原因を調べて、わかったことを報告してください"]) {
  console.log("今   ", show(t, baseline(t)));
  console.log("文節 ", show(t, icu(t)));
}
