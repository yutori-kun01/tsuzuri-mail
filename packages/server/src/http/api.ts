import { normalizeFields, verifyToken } from "@tsuzuri/core";
import type { Context, Hono } from "hono";
import { FORM_OPEN_SQL, confirm, unsubscribe } from "../services/subscription.js";
import { getPreferences, PAUSE_OPTIONS, savePreferences } from "../services/preferences.js";
import { url, type AppContext } from "../context.js";

/**
 * 読者向けの JSON の API（段階 2：読者に見せるページを別のサイト（Xserver など）の静的な HTML にして、ここを呼ぶ）。
 *
 * - トークンは URL に入れず、POST の本文（JSON）で受け取る。静的なページは URL の # の後ろ（fragment）からトークンを読む。
 *   fragment はサーバーに送られないので、ページを置いたサーバーのアクセスログにも、Referer にも残らない。
 * - Cookie は使わない（credentials なしの CORS）。許すオリジンは CORS_ORIGINS（http/app.ts）。
 * - 返す中身は、そのトークンで見てよいものだけ（メールアドレスは返さない）。
 */

async function tokenFrom(c: Context): Promise<string> {
  const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
  return typeof body.token === "string" ? body.token.slice(0, 600) : "";
}

export function registerReaderApi(app: Hono, getCtx: () => Promise<AppContext>, opts: { enqueue: (ids: string[]) => Promise<void> }): void {
  // 登録の確認（ダブルオプトイン）
  app.post("/api/confirm", async (c) => {
    const ctx = await getCtx();
    const r = await confirm(ctx, await tokenFrom(c));
    if (r.status !== "confirmed") return c.json({ ok: false, error: "invalid" }, 400);
    await opts.enqueue([]).catch(() => undefined);
    return c.json({ ok: true, ...(r.thanksUrl ? { redirect: r.thanksUrl } : {}), ...(r.confirmedMessage ? { message: r.confirmedMessage } : {}) });
  });

  // 配信停止（ワンクリック配信停止のヘッダーは /u/<token> に直接向けるので、ここはページのボタン用）
  app.post("/api/unsubscribe", async (c) => {
    const ctx = await getCtx();
    const contactId = verifyToken(await tokenFrom(c), "unsubscribe", ctx.secret);
    if (!contactId) return c.json({ ok: false, error: "invalid" }, 400);
    await unsubscribe(ctx, contactId);
    return c.json({ ok: true });
  });

  // 配信設定の読み出し（POST にしているのは、トークンを URL に載せないため）
  app.post("/api/preferences/get", async (c) => {
    const ctx = await getCtx();
    const contactId = verifyToken(await tokenFrom(c), "preferences", ctx.secret);
    const prefs = contactId ? await getPreferences(ctx, contactId) : undefined;
    if (!prefs) return c.json({ ok: false, error: "invalid" }, 400);
    return c.json({
      ok: true,
      status: prefs.status,
      pausedUntil: prefs.pausedUntil?.toISOString() ?? null,
      pauseOptions: PAUSE_OPTIONS,
      topics: prefs.topics.map((t) => ({ id: t.id, name: t.name, description: t.description, subscribed: t.subscribed })),
    });
  });

  app.post("/api/preferences", async (c) => {
    const ctx = await getCtx();
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown; topics?: unknown; pause?: unknown };
    const contactId = typeof body.token === "string" ? verifyToken(body.token.slice(0, 600), "preferences", ctx.secret) : undefined;
    if (!contactId) return c.json({ ok: false, error: "invalid" }, 400);
    const topics = Array.isArray(body.topics) ? body.topics.filter((x): x is string => typeof x === "string").slice(0, 50) : [];
    const pause = body.pause === "keep" ? "keep" : Number(body.pause) || 0;
    const ok = await savePreferences(ctx, contactId, { subscribedTopicIds: topics, pauseDays: pause });
    return ok ? c.json({ ok: true }) : c.json({ ok: false, error: "not-saved" }, 400);
  });

  // フォームの定義（静的なページにフォームを組み立てるため。受付中のものだけ）
  app.get("/api/forms/:slug", async (c) => {
    const ctx = await getCtx();
    const [f] = await ctx.db.query<{ slug: string; name: string; page_title: string | null; page_description: string | null; button_label: string; privacy_url: string | null; fields: unknown }>(
      `SELECT slug, name, page_title, page_description, button_label, privacy_url, fields FROM forms WHERE slug = $1 AND active AND ${FORM_OPEN_SQL("$2")}`,
      [c.req.param("slug"), ctx.now()],
    );
    if (!f) return c.json({ ok: false, error: "not-found" }, 404);
    return c.json({
      ok: true,
      action: url(ctx, `/f/${f.slug}`),
      title: f.page_title ?? f.name,
      description: f.page_description,
      buttonLabel: f.button_label,
      privacyUrl: f.privacy_url,
      fields: normalizeFields(f.fields),
    });
  });
}
