// 断片をフォルダーの Markdown ファイルとして持つ（docs/requirements.md の 8）。
//
// <フォルダー>/
//   20261210-153012.md     断片 1 件（先頭の欄にタグとアーカイブ）
//   20261210-153012/       添付した画像（あるときだけ）
//     1.png
//
// VS Code に依存しないので、vitest でそのまま試せる。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type Attachment,
  EXT_OF_MIME,
  type Fragment,
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MIME_OF_EXT,
  type MemoFile,
  type Status,
  normalizeTags,
  parseMemo,
  serializeMemo,
  sniffImage,
  titleOf,
} from "../ui/src/memo";

const ID_RE = /^\d{8}-\d{6}(-\d+)?$/;
const IMAGE_RE = /^(\d+)\.(png|jpe?g|gif|webp)$/i;

export class MemoStore {
  constructor(readonly dir: string) {}

  /** 自分で書いたファイル（フォルダーの変更の知らせから外すため）。パス → 書いた時刻 */
  readonly recentWrites = new Map<string, number>();

  private mdPath(id: string) {
    this.checkId(id);
    return path.join(this.dir, `${id}.md`);
  }

  private imageDir(id: string) {
    this.checkId(id);
    return path.join(this.dir, id);
  }

  private checkId(id: string) {
    // パスの外に出ないよう、決まった形の ID だけを受け付ける
    if (!ID_RE.test(id)) throw new Error(`断片の ID が正しくありません: ${id}`);
  }

  private touch(p: string) {
    this.recentWrites.set(p, Date.now());
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** すべての断片（新しい順） */
  list(): Fragment[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const out: Fragment[] = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const id = name.slice(0, -3);
      if (!ID_RE.test(id)) continue;
      try {
        out.push(this.get(id));
      } catch {
        // 読んでいる途中で消えたものなどは飛ばす
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): Fragment {
    const p = this.mdPath(id);
    const text = fs.readFileSync(p, "utf8");
    const st = fs.statSync(p);
    return this.view(id, parseMemo(text), st.mtimeMs);
  }

  private view(id: string, m: MemoFile, mtime: number): Fragment {
    return {
      id,
      body: m.body,
      status: m.archived ? "archived" : "active",
      tags: m.tags,
      createdAt: createdAtOf(id) ?? mtime,
      // utimes は秒の小数で書くので、…303ms が …302.999999ms で返ることがある。切り捨てずに丸める
      updatedAt: Math.round(mtime),
      displayTitle: titleOf(m.body),
      attachments: this.attachments(id),
    };
  }

  private read(id: string): MemoFile {
    return parseMemo(fs.readFileSync(this.mdPath(id), "utf8"));
  }

  private write(id: string, m: MemoFile): Fragment {
    const p = this.mdPath(id);
    this.touch(p);
    fs.writeFileSync(p, serializeMemo(m), "utf8");
    // 同じミリ秒に 2 回書いても新しい方が新しく見えるよう、更新時刻を前より後ろにする
    bumpMtime(p);
    return this.get(id);
  }

  create(body: string, now = new Date()): Fragment {
    this.ensureDir();
    const base = stamp(now);
    let id = base;
    for (let n = 2; fs.existsSync(this.mdPath(id)) || fs.existsSync(path.join(this.dir, id)); n++) id = `${base}-${n}`;
    const p = this.mdPath(id);
    this.touch(p);
    // 同じ名前を同時に作らないよう、ないときだけ作る
    fs.writeFileSync(p, serializeMemo({ tags: [], archived: false, extra: [], body }), { encoding: "utf8", flag: "wx" });
    return this.get(id);
  }

  updateBody(id: string, body: string): Fragment {
    const m = this.read(id);
    if (m.body === body) return this.get(id);
    return this.write(id, { ...m, body });
  }

  setStatus(id: string, status: Status): Fragment {
    const m = this.read(id);
    return this.write(id, { ...m, archived: status === "archived" });
  }

  setTags(id: string, tags: string[]): Fragment {
    const m = this.read(id);
    return this.write(id, { ...m, tags: normalizeTags(tags) });
  }

  /**
   * 断片を消す（本文のファイルと画像のフォルダー）。moveToTrash を渡すと OS のゴミ箱に移し、
   * 移せなかったものはそのまま消す。すべてゴミ箱に移せたら true
   */
  async remove(id: string, moveToTrash?: (p: string) => Promise<void>): Promise<boolean> {
    const targets = [this.mdPath(id), this.imageDir(id)].filter((p) => fs.existsSync(p));
    let trashed = !!moveToTrash;
    for (const p of targets) {
      this.touch(p);
      try {
        if (!moveToTrash) throw new Error("no trash");
        await moveToTrash(p);
      } catch {
        trashed = false;
        fs.rmSync(p, { recursive: true, force: true });
      }
    }
    return trashed;
  }

  delete(id: string) {
    const p = this.mdPath(id);
    this.touch(p);
    fs.rmSync(p, { force: true });
    const dir = this.imageDir(id);
    this.touch(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- 画像 -------------------------------------------------------------------

  attachments(id: string): Attachment[] {
    const dir = this.imageDir(id);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: Attachment[] = [];
    for (const name of names) {
      const m = IMAGE_RE.exec(name);
      if (!m) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(path.join(dir, name));
      } catch {
        continue;
      }
      out.push({
        id: `${id}/${name}`,
        fragmentId: id,
        position: Number(m[1]),
        mime: MIME_OF_EXT[m[2].toLowerCase()],
        size: st.size,
        createdAt: Math.floor(st.birthtimeMs || st.mtimeMs),
      });
    }
    return out.sort((a, b) => a.position - b.position);
  }

  addAttachment(id: string, data: Uint8Array): Fragment {
    if (!fs.existsSync(this.mdPath(id))) throw new Error("断片が見つかりません");
    if (data.length > MAX_IMAGE_BYTES) throw new Error(`画像が大きすぎます（${MAX_IMAGE_BYTES / 1024 / 1024}MB まで）`);
    const mime = sniffImage(data.subarray(0, 16));
    if (!mime) throw new Error("PNG・JPEG・GIF・WebP の画像だけ添付できます");
    const list = this.attachments(id);
    if (list.length >= MAX_ATTACHMENTS) throw new Error(`画像は 1 つの断片に ${MAX_ATTACHMENTS} 枚までです`);
    const n = (list.at(-1)?.position ?? 0) + 1;
    const dir = this.imageDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `${n}.${EXT_OF_MIME[mime]}`);
    this.touch(p);
    fs.writeFileSync(p, data, { flag: "wx" });
    // 画像を足すと断片も新しくなる
    this.touchMd(id);
    return this.get(id);
  }

  removeAttachment(attachmentId: string): Fragment {
    const { id, file } = this.splitAttachmentId(attachmentId);
    const dir = this.imageDir(id);
    const p = path.join(dir, file);
    if (!fs.existsSync(p)) throw new Error("画像が見つかりません");
    this.touch(p);
    fs.rmSync(p);
    if (!fs.readdirSync(dir).length) {
      this.touch(dir);
      fs.rmdirSync(dir);
    }
    this.touchMd(id);
    return this.get(id);
  }

  attachmentData(attachmentId: string): { mime: string; data: Buffer } {
    const { id, file } = this.splitAttachmentId(attachmentId);
    const data = fs.readFileSync(path.join(this.imageDir(id), file));
    return { mime: MIME_OF_EXT[file.split(".").pop()!.toLowerCase()], data };
  }

  private splitAttachmentId(attachmentId: string) {
    const [id, file, ...rest] = attachmentId.split("/");
    if (rest.length || !file || !IMAGE_RE.test(file)) throw new Error("画像が見つかりません");
    this.checkId(id);
    return { id, file };
  }

  private touchMd(id: string) {
    const p = this.mdPath(id);
    this.touch(p);
    bumpMtime(p);
  }

  /** 最近自分で書いたパスか（フォルダーの変更の知らせを、自分の書き込みで出さないため） */
  isOwnWrite(p: string, within = 1500): boolean {
    const now = Date.now();
    for (const [k, t] of this.recentWrites) if (now - t > within) this.recentWrites.delete(k);
    const norm = path.normalize(p);
    for (const k of this.recentWrites.keys()) if (norm === k || norm.startsWith(k + path.sep)) return true;
    return false;
  }
}

/** 更新時刻を今（前の更新時刻より後ろ）にする */
function bumpMtime(p: string) {
  const before = Math.round(fs.statSync(p).mtimeMs);
  const t = Math.max(Date.now(), before + 1);
  fs.utimesSync(p, new Date(t), new Date(t));
}

/** ファイル名にする日時（ローカル時刻） */
export function stamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** ファイル名の日時から作った時刻を読む */
export function createdAtOf(id: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(id);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const t = new Date(y, mo - 1, d, h, mi, s).getTime();
  return Number.isNaN(t) ? null : t;
}

/** 設定の保存先フォルダー。空なら「ドキュメント\プロンプトメモ」。~ と %環境変数% を展開する */
export function memoFolder(setting: string | undefined, home = os.homedir(), env: Record<string, string | undefined> = process.env): string {
  const s = (setting ?? "").trim();
  if (!s) return path.join(home, "Documents", "プロンプトメモ");
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) return path.join(home, s.slice(1));
  return s.replace(/%([^%]+)%/g, (m, name: string) => env[name] ?? m);
}
