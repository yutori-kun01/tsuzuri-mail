/**
 * Cloudflare Workers で動かす本体（DB は Supabase の PostgreSQL、メールは Amazon SES）。
 * VPS 版（src/vps/main.ts）が 1 つのプロセスでしていることを、Workers の仕組みに置き換えている。
 * - fetch：公開ページと管理画面
 * - 毎分（Cron）：シナリオと一斉配信を送信待ちにする → SES のバウンス・苦情を取りに行く → 送信待ちを SES のレート以下で送る
 * - 毎日 3:00 JST（Cron 0 18 * * *）：読者スコアの再計算、R2 へのバックアップ、古いデータの削除
 *
 * Workers は、別のリクエストで作った DB 接続を使い回せない。そのため DB 接続と AppContext は呼び出しごとに作り、
 * Hono のアプリ（createApp）には AsyncLocalStorage 越しに渡す。手順は docs/cloudflare.md。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Hono } from "hono";
import iconNodes from "lucide-static/icon-nodes.json" with { type: "json" };
import htmxScript from "htmx.org/dist/htmx.min.js";
import type { AppContext } from "../context.js";
import { createApp } from "../http/app.js";
import { useIconNodes } from "../admin/icons.js";
import { scheduleDueSteps } from "../services/sequences.js";
import type { Env, ExecutionContext, ScheduledController } from "./bindings.js";
import { buildInvocation, everyMinute, log, NIGHTLY_CRON, nightly, sendIds, sendInterval } from "./jobs.js";
import { cloudflareRateLimit } from "./ratelimit.js";

// Workers ではファイルを読めないので、アイコンの定義はバンドルしたものを使う
useIconNodes(iconNodes);

// ---- HTTP ----

const current = new AsyncLocalStorage<{ ctx: AppContext; tasks: Promise<unknown>[]; env: Env }>();

function store() {
  const s = current.getStore();
  if (!s) throw new Error("no invocation context");
  return s;
}

/** 登録の確認メールなど、すぐ送るべきメールは、応答を返したあとに送る（残りは毎分の処理で送られる） */
async function enqueueNow(ids: string[]): Promise<void> {
  const { ctx, tasks, env } = store();
  tasks.push(
    (async () => {
      // 空のときは登録確定の直後：シナリオの 1 通目（特典など）を送信待ちにしてから送る
      const targets = ids.length ? ids : await scheduleDueSteps(ctx, 50);
      await sendIds(ctx, targets.slice(0, 10), sendInterval(env), Date.now() + 20_000);
    })().catch((e) => log("immediate send error", { error: e instanceof Error ? e.message : String(e) })),
  );
}

let app: Hono | undefined;

function getApp(env: Env): Hono {
  if (app) return app;
  const outer = new Hono();
  outer.use("*", cloudflareRateLimit(env));
  // htmx は node_modules から読めないので、バンドルした本文を返す（VPS 版の /admin/assets/htmx.min.js と同じ内容）
  outer.get("/admin/assets/htmx.min.js", (c) => {
    c.header("Cache-Control", "public, max-age=604800, immutable");
    c.header("Content-Type", "text/javascript; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(htmxScript);
  });
  outer.route(
    "/",
    createApp(async () => store().ctx, {
      enqueue: enqueueNow,
      ...(env.PRIVACY_URL ? { privacyUrl: env.PRIVACY_URL } : {}),
    }),
  );
  app = outer;
  return app;
}

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const hono = getApp(env);
    // DB を使わない応答は、接続を作らずに返す
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response("ok");

    const inv = await buildInvocation(env);
    const tasks: Promise<unknown>[] = [];
    try {
      return await current.run({ ctx: inv.ctx, tasks, env }, () => hono.fetch(request, env, exec as never));
    } finally {
      // 応答のあとの送信が終わってから DB を閉じる
      exec.waitUntil(Promise.allSettled(tasks).then(() => inv.close()));
    }
  },

  async scheduled(controller: ScheduledController, env: Env, exec: ExecutionContext): Promise<void> {
    const inv = await buildInvocation(env);
    const run = (async () => {
      try {
        if (controller.cron === NIGHTLY_CRON) await nightly(inv.ctx, env);
        else {
          const summary = await everyMinute(inv.ctx, env);
          if (Object.values(summary).some((n) => n > 0)) log("every minute", summary);
        }
      } catch (e) {
        log("scheduled error", { cron: controller.cron, error: e instanceof Error ? e.message : String(e) });
        throw e;
      } finally {
        await inv.close();
      }
    })();
    exec.waitUntil(run);
    await run;
  },
};
