import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";

/**
 * 最初のパスキーを登録するための、使い捨てのログインリンク。
 * パスキーだけで管理画面を使う設定では、パスワードでログインできないため、DB に直接つなげる人（= 管理者）だけが
 * `pnpm tsuzuri admin:passkey-link` で発行できるようにする。1 回使うか、期限を過ぎると使えない。
 */

export const SETUP_LINK_MINUTES = 30;

const hash = (token: string) => createHash("sha256").update(token).digest("base64url");

/** リンクの文字列を発行する（DB には SHA-256 だけを残す）。期限切れのものは消す */
export async function createSetupLink(db: Db, now: Date, minutes = SETUP_LINK_MINUTES): Promise<string> {
  await db.query("DELETE FROM admin_setup_links WHERE expires_at <= $1", [now]);
  const token = randomBytes(32).toString("base64url");
  await db.query("INSERT INTO admin_setup_links (token_hash, expires_at) VALUES ($1, $2)", [hash(token), new Date(now.getTime() + minutes * 60_000)]);
  return token;
}

/** 期限内の未使用リンクなら使い切って true */
export async function consumeSetupLink(db: Db, token: string, now: Date): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return false;
  const rows = await db.query<{ token_hash: string }>(
    "DELETE FROM admin_setup_links WHERE token_hash = $1 AND expires_at > $2 RETURNING token_hash",
    [hash(token), now],
  );
  return rows.length > 0;
}
