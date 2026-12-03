// exe・インストーラーのバージョンを「メジャー.マイナー.コミット数」にそろえる。
//   node scripts/set-version.mjs          # パッチ番号を HEAD までのコミット数にする
//   node scripts/set-version.mjs 0.2.0    # 指定したバージョンにする（メジャー・マイナーを上げるとき）
//
// バージョンは Cargo.toml（[workspace.package]）、src-tauri/tauri.conf.json、package.json の 3 か所に書き、
// exe のファイルのプロパティ（ファイル バージョン、製品バージョン）には tauri.conf.json の値が入る。
// CI はビルドの前にこれを引数なしで実行するので、ビルドごとにパッチ番号が増える
// （コミット数を数えるので、checkout は fetch-depth: 0 にする）。
// メジャー・マイナーは Cargo.toml の値を手で上げる（MSI の制限で、メジャー・マイナーは 255、パッチは 65535 まで）。

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const path = (p) => root + p;

const cargoToml = readFileSync(path("Cargo.toml"), "utf8");
const WS_VERSION_RE = /(\[workspace\.package\][^[]*?\nversion\s*=\s*")([^"]+)(")/;
const current = WS_VERSION_RE.exec(cargoToml)?.[2];
if (!current) throw new Error("Cargo.toml の [workspace.package] に version が見つからない");

let version = process.argv[2];
if (!version) {
  const [major, minor] = current.split(".");
  const count = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  version = `${major}.${minor}.${count}`;
}
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
if (!m) throw new Error(`バージョンは 数字.数字.数字 で指定する: ${version}`);
if (Number(m[1]) > 255 || Number(m[2]) > 255 || Number(m[3]) > 65535) {
  throw new Error(`MSI に入らないバージョン（メジャー・マイナーは 255、パッチは 65535 まで）: ${version}`);
}

writeFileSync(path("Cargo.toml"), cargoToml.replace(WS_VERSION_RE, `$1${version}$3`));

for (const file of ["src-tauri/tauri.conf.json", "package.json"]) {
  const text = readFileSync(path(file), "utf8");
  // 整形を崩さないよう、最初の "version" の値だけを書き換える
  const next = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  if (next === text && !text.includes(`"version": "${version}"`)) throw new Error(`${file} に version が見つからない`);
  writeFileSync(path(file), next);
}

console.log(version);
const out = process.env.GITHUB_OUTPUT;
if (out) writeFileSync(out, `version=${version}\n`, { flag: "a" });
