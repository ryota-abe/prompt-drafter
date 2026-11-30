# プロンプト下書きツール

AI に送る前のプロンプトを、Git の参照（ブランチ、コミット、ファイル）やスキル名の補完を効かせながら、
複数並行で書きためておく Windows 常駐アプリ。ホットキーで小窓を呼び出し、書いて Ctrl+Enter を押すと、
呼び出し元のウィンドウ（Claude Code のターミナル、Cursor のエージェントウィンドウ、ブラウザの AI チャット）に貼り付ける。

仕様メモ：「プロンプト下書きツール 仕様メモ」／ UI モック：「プロンプト下書きツール UIモック」

## できること（MVP）

1. **常駐とホットキーの小窓**：既定は `Ctrl+Alt+Space`。押した時点の前面ウィンドウを送信先として覚える。
   タスクトレイに常駐し、ウィンドウを閉じても終了しない（終了はトレイのメニューから）。
2. **断片の保存**：下書きと部品を区別しない「断片」1種類。作業中／アーカイブ、ピン留め。
   Git のコミットメッセージと同じく、本文の1行目（空行は飛ばす）をタイトルとして一覧に出す。
   1行目も本文の一部として送信する。参照1つだけの断片は、コミットの件名やファイルのパスをタイトルにする。
3. **呼び出し元への貼り付け**：`Ctrl+Enter` で送信してアーカイブ、`Ctrl+Shift+Enter` で残して送信。
4. **ワークスペース**：複数のリポジトリと追加のスキルディレクトリを束ねる。`.code-workspace` から取り込める。
   前面ウィンドウのタイトルが登録済みのリポジトリ名と一致したときだけ自動で切り替える。
5. **blob なしクローンと定期取得**：登録したリポジトリを `git clone --bare --filter=blob:none` でアプリの
   データ領域に持ち、10 分ごとに `git fetch` する。作業用のクローンが手元になくても補完できる。
6. **`@` 補完**

   | 入力  | 候補     | 検索の仕方                                   |
   |-------|----------|----------------------------------------------|
   | `@b`  | ブランチ | 名前。最終コミットの新しい順                 |
   | `@c`  | コミット | `git log --graph` のようなツリー（ブランチ・タグ付き）で表示。メッセージで検索（`@c リトライ`）し、短い SHA を挿入。SHA の前方一致も可。絞り込むと一致したコミット同士を線でつなぐ |
   | `@f`  | ファイル | パスの曖昧検索。同名ファイルがあるときだけ区別できる最小限のパスを付ける |
   | `@s`  | スキル   | `.claude/skills/`、`.cursor/rules/`、`~/.claude/skills/` などのスキル名 |
   | `@n`  | 断片     | タイトルと本文。挿入すると中身をコピー       |
   | `@…`  | すべて   | 種類を問わず検索                             |

   ピン留めした断片と最近使ったものを上位に出す。`Tab` で種類を切り替え、`Shift+Enter` で挿入と同時に断片としても保存する。

### キー操作

| キー | 動作 |
|------|------|
| `Ctrl+Alt+Space`（どこでも） | 小窓を呼び出す／隠す |
| `Ctrl+Enter` | 送信してアーカイブ |
| `Ctrl+Shift+Enter` | 残して送信 |
| `Ctrl+P` | 断片を検索して切り替え（「最近コピーしたもの」から断片も作れる） |
| `Ctrl+N` | 新しい断片 |
| `Ctrl+B` | 一覧を隠す／出す |
| `Ctrl+Shift+S` | 選択範囲を新しい断片にする |
| `Esc` | 小窓を隠す |

ホットキーは設定 DB の `kv` テーブルの `hotkey`（例: `Ctrl+Shift+Space`）で変えられる（設定画面は未実装）。

### Vim モード

エディタ右下（送信ボタンの左）の `Vim` ボタンで切り替える（設定 DB の `kv` に `ui.vim` として保存し、次に起動したときも残る）。
オンのあいだ、ボタンは今のモード（`NORMAL` / `INSERT` / `VISUAL` など）を表示する。

- 断片を開いたときはノーマルモードから始まる。
- `Esc` は、挿入・ビジュアルモードや入力途中のコマンド、`:` の入力中なら Vim に渡す。ノーマルモードで押すと小窓を隠す。
- `Ctrl+Enter`、`Ctrl+P`、`Ctrl+N`、`Ctrl+B`、`Ctrl+Shift+S` はアプリの操作が優先する（Vim の `Ctrl+B` や `Ctrl+N` は使えない）。
  挿入モードの `Ctrl+V` は貼り付け。
- `@` 補完は挿入モードでだけ出る。候補が出ているときの `Esc` は、候補を閉じてノーマルモードへ戻る。
- チップ（参照トークン）は1文字として扱う。`l` / `w` などで中に入らず、`x` や `dw` では丸ごと消える。
- Ex コマンド：`:w` 保存、`:q` 小窓を隠す、`:wq` / `:x` 保存して隠す。送信は `Ctrl+Enter` だけ。

## ポータブル版

インストールせずに使える版。CI の成果物 `prompt-drafter-portable`（ZIP）を展開し、
`prompt-drafter.exe` を起動する。

- exe と同じフォルダーに `portable.txt`（または `data` フォルダー）があると、ポータブル版として動く。
  データ（断片の DB、リポジトリのクローン、WebView のプロファイル）はすべて同じフォルダーの `data\` に置き、
  `%APPDATA%` や `%LOCALAPPDATA%` には書かない。
- `portable.txt` を消すと、インストール版と同じく `%APPDATA%\dev.prompt-drafter.app\` を使う。
- 必要なもの：Microsoft Edge WebView2 ランタイム（Windows 10/11 には通常入っている）と Git。
- フォルダーごと別の PC にコピーすれば同じ状態で使える。ただしワークスペースに登録したローカルの
  リポジトリのパスは PC ごとに違うことがあるので、その場合は登録し直す。

## 構成

```
crates/drafter-core   OS にも UI にも依存しない中核（Linux でテストできる）
  token.rs            本文中の参照トークン  @[auth.ts](f://web/src/lib/auth.ts)
  store.rs            断片・ワークスペース・送信履歴（SQLite）
  workspace.rs        ワークスペース、.code-workspace の取り込み、ウィンドウタイトルからの判定
  git.rs              blob なしベアクローン、fetch、索引（ブランチ／コミット／ファイル）
  skills.rs           スキルの走査
  complete.rs         @ 補完の検索と並べ方（@c のツリー用に、絞り込み時の親の置き換えも）
  title.rs            本文の1行目からタイトルを作る
crates/drafter-os     OS 連携のトレイト（Platform）と実装
  lib.rs              トレイトと DummyPlatform（Linux での開発・テスト用）
  windows_impl.rs     前面ウィンドウの取得、フォーカスを戻して Ctrl+V、クリップボード履歴（WinRT）
src-tauri             Tauri 本体：コマンド、ホットキー、トレイ、定期取得
ui                    TypeScript + CodeMirror 6 の画面（Tauri の外ではモックのバックエンドで動く）
  src/graph.ts        @c のツリーのレーン割り当てと SVG
e2e/run.mjs           モックのバックエンドでの UI の E2E
```

- 本文はプレーンテキストで保存し、参照は `@[ラベル](種類://リポジトリ/完全な値)` というトークンで埋め込む。
  エディタではチップとして表示し、送信時はラベル（短い SHA、ファイル名など）に展開する。
  完全な値（フル SHA、リポジトリ内パス）を持っているので、フルパスへの展開（`RenderMode::FullPaths`）もできる。
- データは `%APPDATA%\dev.prompt-drafter.app\`（`drafter.sqlite3` と `repos\`）に置く。ポータブル版では exe の隣の `data\`。

## 開発

必要なもの：Rust（stable）、Node.js 22、Git。Linux では Tauri の依存パッケージ
（`libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev`）。

```bash
npm install
```

```bash
npm run tauri dev
```

UI だけをブラウザで触る（モックのバックエンドで動く）：

```bash
npm run dev
```

テスト：

```bash
cargo test --workspace
```

```bash
npm test
```

```bash
npm run e2e
```

Windows 固有の部分（`crates/drafter-os/src/windows_impl.rs`）は Linux から型チェックだけできる：

```bash
rustup target add x86_64-pc-windows-msvc
```

```bash
cargo check -p drafter-os --target x86_64-pc-windows-msvc
```

実機での確認は GitHub Actions の `windows-latest`（`.github/workflows/ci.yml`、インストーラーを成果物として保存）か手元の Windows で行う。

インストーラーを作る（Windows で）：

```bash
npx tauri build
```

## 未実装（仕様メモの順番の 4 以降）

- 一覧のフィルタの拡張、本文中のブランチや SHA がリポジトリから消えたときのアーカイブの提案
- クリップボード履歴の `@` 候補への表示（`Ctrl+P` の一覧には出している）
- 似た過去のプロンプトの検索
- ホットキーの設定画面
- 送信時にファイル名をフルパスへ展開する操作（仕様メモの未決事項。中核側の `RenderMode::FullPaths` は実装済み）
