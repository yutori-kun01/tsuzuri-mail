import { gzipSync } from "node:zlib";
import { createToken, verifyToken } from "@tsuzuri/core";
import type { FileStorage, StoredFile } from "../context.js";
import type { BackupWriter } from "../services/backup.js";
import type { R2Bucket } from "./bindings.js";

/** 特典ファイルのリンクの有効時間（VPS 版と同じ） */
const FILE_LINK_MINUTES = 10;

/**
 * R2 に置いた特典ファイルを配る。リンクは VPS 版と同じく「キーと有効期限」に署名したもので、/files/<token> で配信する。
 * R2 のバケットは公開しない（読者は署名付きのリンクからだけ取れる）。
 */
export class R2FileStorage implements FileStorage {
  constructor(
    private readonly bucket: R2Bucket,
    private readonly publicBaseUrl: string,
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async downloadUrl(key: string): Promise<string> {
    const exp = this.now().getTime() + FILE_LINK_MINUTES * 60_000;
    return `${this.publicBaseUrl}/files/${createToken("file", `${exp}|${key}`, this.secret)}`;
  }

  /** トークンを確かめてキーを返す（期限切れ・形の正しくないキーは undefined） */
  resolveToken(token: string): string | undefined {
    const subject = verifyToken(token, "file", this.secret);
    if (!subject) return undefined;
    const bar = subject.indexOf("|");
    const exp = Number(subject.slice(0, bar));
    const key = subject.slice(bar + 1).replace(/^\/+/, "");
    if (!Number.isFinite(exp) || exp < this.now().getTime() || !key) return undefined;
    // ディスク版の「ディレクトリの外」に当たるものを弾く（R2 にはディレクトリは無いが、キーの形をそろえる）
    if (key.split("/").some((p) => p === ".." || p === ".")) return undefined;
    return key;
  }

  async openByToken(token: string): Promise<StoredFile | undefined> {
    const key = this.resolveToken(token);
    if (!key) return undefined;
    const obj = await this.bucket.get(key);
    if (!obj) return undefined;
    return { name: key.split("/").pop() ?? key, size: obj.size, body: obj.body };
  }
}

/** 毎晩のバックアップを R2 の daily/<日付>/ に書く */
export function r2BackupWriter(bucket: R2Bucket, day: string): BackupWriter {
  return {
    async write(name, ndjson) {
      await bucket.put(`daily/${day}/${name}.ndjson.gz`, gzipSync(ndjson), {
        httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
      });
    },
  };
}

/** keepDays より古い日付のバックアップを消す。消した日数を返す */
export async function pruneR2Backups(bucket: R2Bucket, keepDays: number, now: Date): Promise<number> {
  const edge = new Date(now.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10);
  const days: string[] = [];
  let cursor: string | undefined;
  do {
    const r = await bucket.list({ prefix: "daily/", delimiter: "/", ...(cursor ? { cursor } : {}) });
    for (const p of r.delimitedPrefixes) {
      const day = p.slice("daily/".length).replace(/\/$/, "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < edge) days.push(day);
    }
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);

  for (const day of days) {
    let c: string | undefined;
    do {
      const r = await bucket.list({ prefix: `daily/${day}/`, ...(c ? { cursor: c } : {}) });
      if (r.objects.length) await bucket.delete(r.objects.map((o) => o.key));
      c = r.truncated ? r.cursor : undefined;
    } while (c);
  }
  return days.length;
}
