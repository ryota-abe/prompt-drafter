// 本物の VS Code を起動して拡張を試す（CI の Linux で xvfb-run の下で動かす）。
//   npm run build && npm run test:vscode
import { runTests } from "@vscode/test-electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "memo-vscode-"));
try {
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, "test", "vscode", "suite.cjs"),
    launchArgs: ["--disable-extensions", "--disable-workspace-trust", "--user-data-dir", path.join(tmp, "user"), path.join(tmp, "work")],
    extensionTestsEnv: { MEMO_TEST_DIR: path.join(tmp, "メモ") },
  });
} catch (e) {
  console.error(e);
  process.exit(1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
