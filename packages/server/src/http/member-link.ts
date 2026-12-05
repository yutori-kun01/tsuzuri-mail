/**
 * 会員サイト（greed-learning）から呼ばれる API。
 * /pair だけは連携コードの鍵で、それ以外は共通鍵の署名で確かめる。
 */
import type { Context, Hono } from "hono";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyBody } from "@tsuzuri/core";
import type { AppContext } from "../context.js";
import { activeLink, completePairing, listTagNames, lookupByCodeHash, unlink } from "../services/member-link.js";

type Ctx = () => Promise<AppContext>;

export function registerMemberLinkApi(app: Hono, getCtx: Ctx): void {
  /** 連携の申し込み：{ token, siteUrl } → { secret } */
  app.post("/api/member-link/pair", async (c) => {
    const ctx = await getCtx();
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown; siteUrl?: unknown };
    if (typeof body.token !== "string" || typeof body.siteUrl !== "string") return c.json({ ok: false, error: "invalid" }, 400);
    const r = await completePairing(ctx, body.token, body.siteUrl);
    if (!r.ok) return c.json({ ok: false, error: r.error }, r.error === "bad-url" ? 400 : 403);
    console.log(JSON.stringify({ msg: "member-link.paired" }));
    return c.json({ ok: true, secret: r.secret });
  });

  /** 署名を確かめて、JSON の本文を返す。違えば undefined */
  const verified = async (c: Context, ctx: AppContext): Promise<Record<string, unknown> | undefined> => {
    const link = await activeLink(ctx);
    if (!link) return undefined;
    const raw = await c.req.text();
    const ok = verifyBody(link.secret, c.req.header(TIMESTAMP_HEADER), c.req.header(SIGNATURE_HEADER), raw, Math.floor(ctx.now().getTime() / 1000));
    if (!ok) return undefined;
    try {
      const v = JSON.parse(raw || "{}") as unknown;
      return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };

  /** 連携の確認とタグ一覧（会員サイトの「タグとプランの対応」画面用） */
  app.post("/api/member-link/tags", async (c) => {
    const ctx = await getCtx();
    if (!(await verified(c, ctx))) return c.json({ ok: false }, 401);
    return c.json({ ok: true, tags: await listTagNames(ctx) });
  });

  /** パスコードの照会：{ codeHash } → { contactId, tags, sources } */
  app.post("/api/member-link/redeem", async (c) => {
    const ctx = await getCtx();
    const body = await verified(c, ctx);
    if (!body) return c.json({ ok: false }, 401);
    const info = typeof body.codeHash === "string" ? await lookupByCodeHash(ctx, body.codeHash) : undefined;
    if (!info) return c.json({ ok: false, error: "not-found" }, 404);
    console.log(JSON.stringify({ msg: "member-link.redeem", contact: info.contactId }));
    return c.json({ ok: true, contactId: info.contactId, tags: info.tags, sources: info.sources });
  });

  /** 会員サイト側で連携を解除したとき */
  app.post("/api/member-link/unpair", async (c) => {
    const ctx = await getCtx();
    if (!(await verified(c, ctx))) return c.json({ ok: false }, 401);
    await unlink(ctx);
    console.log(JSON.stringify({ msg: "member-link.unpaired" }));
    return c.json({ ok: true });
  });
}
