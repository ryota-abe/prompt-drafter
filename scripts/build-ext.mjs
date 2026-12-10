// 拡張の本体（ext/extension.ts）を dist/extension.js に 1 つにまとめる。vscode は VS Code が渡すので含めない。
import { build } from "esbuild";

await build({
  entryPoints: ["ext/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "warning",
});
