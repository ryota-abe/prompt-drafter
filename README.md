# プロンプトメモ

思いついたプロンプトを手軽に書きため、あとで探して、補完を使って楽に使い回すための Windows 常駐アプリ。
ホットキーで小さなメモの窓を呼び出し、ブラウザやほかのアプリを見ながら書いて、クリップボードで渡す。
Windows のメモ帳に、検索・補完・一覧を足したものを目指している。要件は `docs/requirements.md`。

（このリポジトリの名前は以前の「プロンプト下書きツール」のまま。アプリの名前・識別子・データの置き場所は新しくしたので、
以前のアプリのデータは引き継がない。）

## できること

1. **常駐とホットキーの小窓**：既定は `Ctrl+Alt+Space`。押すと小窓を出し、出ていて前面にあれば隠す。
   - 小窓はいつも最前面に出る。タスクトレイに常駐し、閉じても終了しない（終了はトレイのメニューから）。
   - 位置と大きさは覚えておき、次も同じところに出す（今のモニターから外れていれば既定の位置）。
   - ホットキーを登録できなかったとき（ほかのアプリが使っているときなど）は、小窓を開いたときに知らせる。
2. **断片**：メモは 1 件ずつ「断片」として保存する。本文の 1 行目（空行は飛ばす）をタイトルとして一覧に出す。
   - 状態は「作業中」と「アーカイブ」の 2 つだけ。アーカイブは手で行う（ヘッダーのボタンか一覧の行のボタン）。
   - 一覧には作業中の断片を新しい順に出す。下の「アーカイブ N」でアーカイブした断片の一覧に切り替える。
   - アーカイブした断片を開くと「作業中に戻す」を出す。アーカイブしたままでも書き直せる。
3. **コピー**：`Ctrl+Enter`（または右下のコピーのボタン、一覧の行のコピーのボタン）で本文をクリップボードに入れる。
   - 先頭の空行と末尾の空白は落としてコピーする。コピーしてもアーカイブはしない。
   - 添付した画像は、サムネイルの「コピー」で 1 枚ずつクリップボードに入れる。
4. **検索**（`Ctrl+P`）：タイトルと本文で断片を探して開く。既定は作業中もアーカイブも混ぜて探し、`Tab` で
   作業中 → アーカイブ → すべて と絞る。`Ctrl+Enter` で開かずに本文をコピーする。
5. **過去の断片からの補完**：アーカイブしたものも含め、すべての断片の本文から、スマホの予測入力のように文節単位で続きを出す
   （詳しくは `docs/history-completion.md`、文節の区切り方は `docs/phrase-completion.md`）。
   - 打っているあいだ、1 位の候補をカーソルの後ろに薄く出す（ゴーストテキスト）。`Tab` で確定すると、すぐ次の文節を出す。
     打ちかけの文節の続きなら候補をカーソルの下に並べ、`↑↓` で選んで `Enter` で確定する（選ぶまでは `Enter` は改行）。
   - 改行した行頭では、前の行の終わりを見て次の行の最初の文節を出す（「…に反映しました。」の次の行に「動作確認を」）。
   - 直前の文節（最大 3 つ）が同じところの続きを上にする。ブランチ名・ファイル名・識別子の後ろは、名前が違っても
     同じ種類の後ろに来た語を出す（`main に|マージして` → `feature/x に` の後ろに「マージして」）。
   - `github.com/…` のように `https://` を省いて打った URL にも一致する。`Ctrl+→` で 1 文節ずつ確定する。
   - `Ctrl+Space`（または `Ctrl+J`）で一覧を開き、今打っている語を含む単語・言い回し・URL を部分一致で選べる。
     `↑↓` で選んで `Tab`・`Enter` で確定する。種類は `←→` で切り替える。
     `Shift+Delete` で選んでいる候補を以後出さないようにする。
   - 予測は表示設定で切れる。
6. **画像の添付**：スクリーンショットなどの画像を断片に添付して残す（詳しくは `docs/image-attachments.md`）。
   - エディタで画像だけを `Ctrl+V` すると添付する（文字列もあるときは文字列を貼る）。画像ファイルのドロップでも添付できる。
   - 添付した画像はエディタの上にサムネイルで並ぶ。クリックで拡大、コピー、添付から外す。
   - 1 枚 10MB まで、1 つの断片に 20 枚まで（PNG・JPEG・GIF・WebP）。
7. **データの書き出しと読み込み**：ヘッダーの「⋯」のメニューの「データを書き出す…」で、断片と画像を
   1 つの JSON ファイル（`prompt-memo-YYYYMMDD.json`）に保存する。「データを読み込む…」はそのファイルを
   今のデータに**統合**する（置き換えではないので、手元のデータは消えない）。
   - 同じ ID の断片がなければ追加し、あれば更新時刻が新しい方を残す。同じファイルを何度読み込んでも増えない。
   - 設定（ホットキー、表示設定、補完の除外リスト）は含めない。
   - 以前のアプリ（プロンプト下書きツール）の書き出しファイルは読めない。

### キー操作

| キー | 動作 |
|------|------|
| `Ctrl+Alt+Space`（どこでも） | 小窓を呼び出す／隠す |
| `Ctrl+Enter` | 本文をコピー（アーカイブはしない） |
| `Ctrl+P` | 断片を検索して開く |
| `Ctrl+N` | 新しい断片 |
| `Ctrl+B` | 一覧を隠す／出す |
| `Alt+Z` | 長い行の折り返しを切り替える（ヘッダーのボタンでも同じ） |
| `Ctrl+Shift+S` | 選択範囲を新しい断片にする |
| `Tab` / `Ctrl+→` | 予測の候補を確定／1 文節だけ確定 |
| `↑↓` → `Enter` | 予測の候補の一覧から選んで確定 |
| `Ctrl+Space`（`Ctrl+J`） | 過去の断片からの補完の一覧を開く |
| `Esc` | 小窓を隠す |

ホットキーは設定 DB の `kv` テーブルの `hotkey`（例: `Ctrl+Shift+Space`）で変えられる（設定画面は未実装）。

### 表示設定

「⋯」のメニューの「表示設定…」で、エディタ本文のフォントと文字サイズ（12〜24px、既定 14px）、
行の高さ（文字サイズの 1.2〜2.4 倍、既定 1.4 倍）を選べる
（設定 DB の `kv` に `ui.editor_font`、`ui.editor_font_size`、`ui.editor_line_height` として保存）。
過去の断片からのゴーストテキストのオン／オフもここで切り替える（`ui.suggest_ghost`）。
フォントの一覧は Windows に標準で入っているものが中心。PC に入っていないフォントは既定のフォントで表示される。

長い行の折り返しは、ダイアログを開かずにその場で切り替える：ヘッダーの折り返しのボタンか `Alt+Z`。
既定は折り返す。切り替えた状態は覚えておく（`ui.editor_wrap`）。

## データの置き場所

- インストール版：`%APPDATA%\dev.prompt-memo.app\memo.sqlite3`（断片・画像・設定）。
- ポータブル版：exe の隣の `data\`（下を参照）。

## ポータブル版

インストールせずに使える版。[Releases](https://github.com/ryota-abe/prompt-drafter/releases/latest) の
`prompt-memo-portable-<バージョン>.zip` を展開し、`prompt-memo.exe` を起動する。

- exe と同じフォルダーに `portable.txt`（または `data` フォルダー）があると、ポータブル版として動く。
  データ（断片の DB、WebView のプロファイル）はすべて同じフォルダーの `data\` に置き、
  `%APPDATA%` や `%LOCALAPPDATA%` には書かない。
- `portable.txt` を消すと、インストール版と同じく `%APPDATA%\dev.prompt-memo.app\` を使う。
- 必要なもの：Microsoft Edge WebView2 ランタイム（Windows 10/11 には通常入っている）。

## バージョンと更新

アプリに自動更新はない（ウイルス対策ソフトに誤解されないよう、ネットワークに出ていく処理を持たない）。
新しい版は [Releases の最新](https://github.com/ryota-abe/prompt-drafter/releases/latest) から手で入れ替える。
インストーラー（NSIS の exe か MSI）なら上書きでインストールし、ポータブル版なら `prompt-memo.exe` を入れ替える
（`data\` はそのまま）。

exe とインストーラーのバージョンは「メジャー.マイナー.コミット数」（例：`0.1.73`）。CI（Windows）がビルドの前に
`node scripts/set-version.mjs` を実行し、パッチ番号を HEAD までのコミット数にする。exe のプロパティ、トレイのメニュー、
成果物の名前でどのビルドかが分かり、インストーラーは古い版を上書きする。

main に push されるたびに、CI（Windows）がタグ `v<バージョン>` のリリースを作り、インストーラー（NSIS の exe と MSI）と
ポータブル版の ZIP を置く。プルリクエストのビルドはリリースにせず、Actions の成果物にだけ残す。

- メジャー・マイナーを上げるときは `Cargo.toml` の `[workspace.package]` の `version` を手で書き換える
  （`node scripts/set-version.mjs 0.2.0` で 3 か所をまとめて書き換えられる）。パッチ番号は CI が決めるのでコミットしない。
- バージョンは `Cargo.toml`、`src-tauri/tauri.conf.json`、`package.json` の 3 か所にあり、exe には `tauri.conf.json` の値が入る。

## 構成

```
crates/drafter-core   OS にも UI にも依存しない中核（Linux でテストできる）
  store.rs            断片と設定（SQLite）
  attachment.rs       断片に添付した画像（SQLite の BLOB）
  backup.rs           データの書き出しと読み込み（JSON、統合）
  title.rs            本文の1行目からタイトルを作る
crates/drafter-os     OS 連携のトレイト（Platform）と実装
  lib.rs              トレイトと DummyPlatform（Linux での開発・テスト用）
  clip_image.rs       添付した画像をクリップボードの形式（PNG と DIB）にする
  windows_impl.rs     クリップボードへの文字列と画像のコピー
src-tauri             Tauri 本体：コマンド、ホットキー、トレイ、小窓の位置の記憶
ui                    TypeScript + CodeMirror 6 の画面（Tauri の外ではモックのバックエンドで動く）
  src/suggest.ts      過去の断片からの補完の検索と並べ方
  src/phrase.ts       文節の区切りと語の種類
e2e/run.mjs           モックのバックエンドでの UI の E2E
scripts/set-version.mjs  exe・インストーラーのバージョン（メジャー.マイナー.コミット数）を書き込む
```

## 開発

必要なもの：Rust（stable）、Node.js 22。Linux では Tauri の依存パッケージ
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

## 未実装

- ホットキーの設定画面
- 画像の並べ替え、アーカイブした断片の画像を一定期間で消す
