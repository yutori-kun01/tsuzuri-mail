/**
 * 会員サイト（greed-learning）との連携。
 *
 * 流れ
 * 1. tsuzuri の管理画面で連携コードを発行し、会員サイトの管理画面に貼る。
 *    会員サイトが /api/member-link/pair を呼び、共通鍵を受け取る（両方の管理画面に入れる人だけが連携できる）。
 * 2. メールの %会員パスコード% を送るときに、その読者のパスコードを発行（ハッシュを記録）する。
 * 3. 会員サイトでパスコードが入力されると、会員サイトが /api/member-link/redeem で照会し、読者の id とタグを受け取る。
 * 4. 毎分の処理で、パスコードを渡した読者のタグが変わっていれば会員サイトへ送る（タグで講座の閲覧可否が決まる）。
 *
 * 会員サイトへ渡すのは contact id・タグ名・フォーム名だけ。メールアドレスは渡さない。
 */
import {
  memberPasscode,
  openSealedSecret,
  passcodeHash,
  randomToken,
  sealSecret,
  sha256Hex,
  signedHeaders,
  tagDigest,
  encodePairingCode,
} from "@tsuzuri/core";
import type { AppContext } from "../context.js";

/** 連携コードの有効期間 */
export const PAIRING_TTL_MS = 30 * 60 * 1000;
/** 1 回の同期で送る読者の数 */
const SYNC_BATCH = 200;

export interface MemberLinkRow {
  site_url: string | null;
  secret_sealed: string | null;
  pairing_token_hash: string | null;
  pairing_expires_at: Date | null;
  linked_at: Date | null;
  last_sync_at: Date | null;
  last_error: string | null;
}

export interface ActiveLink {
  siteUrl: string;
  secret: string;
}

export async function loadLinkRow(ctx: AppContext): Promise<MemberLinkRow | undefined> {
  const [row] = await ctx.db.query<MemberLinkRow>(
    "SELECT site_url, secret_sealed, pairing_token_hash, pairing_expires_at, linked_at, last_sync_at, last_error FROM member_link WHERE id = 1",
  );
  return row;
}

/** 連携済みなら会員サイトの URL と共通鍵を返す */
export async function activeLink(ctx: AppContext): Promise<ActiveLink | undefined> {
  const row = await loadLinkRow(ctx);
  if (!row?.site_url || !row.secret_sealed || !row.linked_at) return undefined;
  const secret = openSealedSecret(row.secret_sealed, ctx.secret);
  return secret ? { siteUrl: row.site_url, secret } : undefined;
}

/** 連携コードを発行する（前に発行したコードは使えなくなる）。画面に 1 回だけ表示する */
export async function issuePairingCode(ctx: AppContext): Promise<{ code: string; expiresAt: Date }> {
  const token = randomToken();
  const expiresAt = new Date(ctx.now().getTime() + PAIRING_TTL_MS);
  await ctx.db.query(
    `INSERT INTO member_link (id, pairing_token_hash, pairing_expires_at, updated_at) VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET pairing_token_hash = EXCLUDED.pairing_token_hash, pairing_expires_at = EXCLUDED.pairing_expires_at, updated_at = EXCLUDED.updated_at`,
    [sha256Hex(token), expiresAt, ctx.now()],
  );
  return { code: encodePairingCode({ url: ctx.publicBaseUrl, token }), expiresAt };
}

export type PairResult = { ok: true; secret: string } | { ok: false; error: "invalid" | "expired" | "bad-url" };

/** 会員サイトからの連携の申し込み。連携コードの鍵が合えば共通鍵を作って返す（鍵は 1 回で使えなくなる） */
export async function completePairing(ctx: AppContext, token: string, siteUrlRaw: string): Promise<PairResult> {
  let siteUrl: string;
  try {
    const u = new URL(siteUrlRaw);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))) {
      return { ok: false, error: "bad-url" };
    }
    siteUrl = u.origin;
  } catch {
    return { ok: false, error: "bad-url" };
  }
  const secret = randomToken(32);
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx.query<{ pairing_expires_at: Date | null }>(
      "SELECT pairing_expires_at FROM member_link WHERE id = 1 AND pairing_token_hash = $1 FOR UPDATE",
      [sha256Hex(token)],
    );
    if (!row) return { ok: false, error: "invalid" } as const;
    if (!row.pairing_expires_at || new Date(row.pairing_expires_at) < ctx.now()) return { ok: false, error: "expired" } as const;
    await tx.query(
      `UPDATE member_link SET site_url = $1, secret_sealed = $2, linked_at = $3, pairing_token_hash = NULL, pairing_expires_at = NULL,
              last_error = NULL, updated_at = $3 WHERE id = 1`,
      [siteUrl, sealSecret(secret, ctx.secret), ctx.now()],
    );
    // 連携し直したら、全員のタグを送り直す
    await tx.query("UPDATE member_passcodes SET synced_digest = NULL");
    return { ok: true, secret } as const;
  });
}

/** 連携を解除する（読者・パスコードの記録は残す） */
export async function unlink(ctx: AppContext): Promise<void> {
  await ctx.db.query(
    `UPDATE member_link SET site_url = NULL, secret_sealed = NULL, linked_at = NULL, pairing_token_hash = NULL, pairing_expires_at = NULL,
            last_error = NULL, updated_at = $1 WHERE id = 1`,
    [ctx.now()],
  );
}

/** 読者の会員パスコードを発行する（同じ読者には同じ値）。メールに差し込むときに呼ぶ */
export async function issueMemberPasscode(ctx: AppContext, contactId: string): Promise<string> {
  const code = memberPasscode(ctx.secret, contactId);
  await ctx.db.query(
    "INSERT INTO member_passcodes (contact_id, code_hash, issued_at) VALUES ($1, $2, $3) ON CONFLICT (contact_id) DO NOTHING",
    [contactId, passcodeHash(code), ctx.now()],
  );
  return code;
}

export interface MemberState {
  contactId: string;
  /** 読者が削除された */
  deleted: boolean;
  tags: string[];
}

async function statesFor(ctx: AppContext, where: string, params: unknown[]): Promise<(MemberState & { digest: string; syncedDigest: string | null })[]> {
  const rows = await ctx.db.query<{ contact_id: string; exists: boolean; tags: string[] | null; synced_digest: string | null }>(
    `SELECT mp.contact_id, (c.id IS NOT NULL) AS exists, mp.synced_digest,
            (SELECT array_agg(t.name ORDER BY t.name) FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = mp.contact_id) AS tags
       FROM member_passcodes mp LEFT JOIN contacts c ON c.id = mp.contact_id
      WHERE ${where}`,
    params,
  );
  return rows.map((r) => {
    const deleted = !r.exists;
    const tags = deleted ? [] : (r.tags ?? []);
    return { contactId: r.contact_id, deleted, tags, digest: tagDigest(tags, deleted), syncedDigest: r.synced_digest };
  });
}

export interface RedeemInfo extends MemberState {
  /** 読者が登録したフォームの名前（会員サイトの履歴に表示する） */
  sources: string[];
}

/** パスコードのハッシュから読者を探す（会員サイトからの照会） */
export async function lookupByCodeHash(ctx: AppContext, codeHash: string): Promise<RedeemInfo | undefined> {
  if (!/^[0-9a-f]{64}$/.test(codeHash)) return undefined;
  const [state] = await statesFor(ctx, "mp.code_hash = $1", [codeHash]);
  if (!state || state.deleted) return undefined;
  const sources = await ctx.db.query<{ name: string }>(
    `SELECT DISTINCT f.name FROM consents co JOIN channels ch ON ch.id = co.channel_id JOIN forms f ON f.id = co.form_id
      WHERE ch.contact_id = $1 AND co.confirmed_at IS NOT NULL ORDER BY f.name`,
    [state.contactId],
  );
  // 照会で渡した状態は同期済みとして扱う
  await ctx.db.query("UPDATE member_passcodes SET synced_digest = $2, synced_at = $3 WHERE contact_id = $1", [state.contactId, state.digest, ctx.now()]);
  return { contactId: state.contactId, deleted: false, tags: state.tags, sources: sources.map((s) => s.name) };
}

export async function listTagNames(ctx: AppContext): Promise<string[]> {
  return (await ctx.db.query<{ name: string }>("SELECT name FROM tags ORDER BY name")).map((t) => t.name);
}

export type Fetch = (input: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/**
 * パスコードを渡した読者のうち、タグが変わった人を会員サイトへ送る。毎分の処理から呼ぶ。
 * 送れなかった分は次の回にもう一度送る。削除された読者は送れたら記録を消す。
 */
export async function syncMembers(ctx: AppContext, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<{ sent: number; error?: string }> {
  const link = await activeLink(ctx);
  if (!link) return { sent: 0 };
  const changed = (await statesFor(ctx, "true", [])).filter((s) => s.digest !== s.syncedDigest).slice(0, SYNC_BATCH);
  if (changed.length === 0) return { sent: 0 };

  const body = JSON.stringify({ members: changed.map(({ contactId, deleted, tags }) => ({ contactId, deleted, tags })) });
  let error: string | undefined;
  try {
    const res = await fetchImpl(`${link.siteUrl}/api/integrations/tsuzuri/sync`, {
      method: "POST",
      headers: signedHeaders(link.secret, body, Math.floor(ctx.now().getTime() / 1000)),
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) error = `会員サイトが ${res.status} を返しました`;
  } catch (e) {
    error = `会員サイトに接続できませんでした（${e instanceof Error ? e.name : "error"}）`;
  }
  if (error) {
    await ctx.db.query("UPDATE member_link SET last_error = $1, updated_at = $2 WHERE id = 1", [error, ctx.now()]);
    return { sent: 0, error };
  }
  await ctx.db.transaction(async (tx) => {
    for (const s of changed) {
      if (s.deleted) await tx.query("DELETE FROM member_passcodes WHERE contact_id = $1", [s.contactId]);
      else await tx.query("UPDATE member_passcodes SET synced_digest = $2, synced_at = $3 WHERE contact_id = $1", [s.contactId, s.digest, ctx.now()]);
    }
    await tx.query("UPDATE member_link SET last_sync_at = $1, last_error = NULL, updated_at = $1 WHERE id = 1", [ctx.now()]);
  });
  return { sent: changed.length };
}

/** 管理画面の表示用 */
export async function linkSummary(ctx: AppContext): Promise<{ row: MemberLinkRow | undefined; issued: number; pending: number }> {
  const row = await loadLinkRow(ctx);
  const states = await statesFor(ctx, "true", []);
  return { row, issued: states.filter((s) => !s.deleted).length, pending: states.filter((s) => s.digest !== s.syncedDigest).length };
}
