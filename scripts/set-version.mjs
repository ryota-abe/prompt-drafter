// 拡張（VSIX）のバージョンを「メジャー.マイナー.コミット数」にそろえる。
//   node scripts/set-version.mjs          # パッチ番号を HEAD までのコミット数にする
//   node scripts/set-version.mjs 0.2.0    # 指定したバージョンにする（メジャー・マイナーを上げるとき）
//
// バージョンは package.json に書く。CI はビルドの前にこれを引数なしで実行するので、ビルドごとにパッチ番号が増える
// （コミット数を数えるので、checkout は fetch-depth: 0 にする）。メジャー・マイナーは package.json の値を手で上げる。

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const file = root + "package.json";
const text = readFileSync(file, "utf8");
const current = JSON.parse(text).version;

let version = process.argv[2];
if (!version) {
  const [major, minor] = current.split(".");
  const count = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  version = `${major}.${minor}.${count}`;
}
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`バージョンは 数字.数字.数字 で指定する: ${version}`);

// 整形を崩さないよう、最初の "version" の値だけを書き換える
writeFileSync(file, text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`));

console.log(version);
const out = process.env.GITHUB_OUTPUT;
if (out) writeFileSync(out, `version=${version}\n`, { flag: "a" });
