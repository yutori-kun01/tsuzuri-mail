/**
 * Cloudflare Workers 版の定期処理と、呼び出しごとの AppContext の組み立て。
 * worker.ts から使う。テストで読み込めるよう、バンドル専用の取り込み（htmx・アイコン）はここに置かない。
 */
import { loadSettings, refreshSettings, settingsFromEnv, type AppContext } from "../context.js";
import { pgDb } from "../db.js";
import { ConsoleProvider } from "../providers/ses.js";
import { exportAll, pruneOldData } from "../services/backup.js";
import { runAutomations } from "../services/automations.js";
import { syncMembers } from "../services/member-link.js";
import { launchDueBroadcasts } from "../services/broadcasts.js";
import { dueQueuedMessages, stuckSendingCount } from "../services/queue.js";
import { recomputeAllScores } from "../services/scoring.js";
import { sendMessage } from "../services/sending.js";
import { handleSesEvent } from "../services/ses-events.js";
import { scheduleDueSteps } from "../services/sequences.js";
import { parseSesEventBody } from "../vps/ses-events.js";
import { awsClient, SesHttpProvider, sesHttpIdentityStatus, SqsHttp } from "./aws.js";
import type { Env } from "./bindings.js";
import { pruneR2Backups, r2BackupWriter, R2FileStorage } from "./storage.js";

/** 毎晩の処理の Cron（UTC の 18:00 = 日本時間の 3:00）。wrangler.jsonc の triggers.crons と合わせる */
export const NIGHTLY_CRON = "0 18 * * *";

export const log = (msg: string, extra?: Record<string, unknown>) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...(extra ?? {}) }));

type ClosableDb = AppContext["db"] & { end(): Promise<void> };

/** 呼び出し 1 回分の部品。DB 接続は最後に閉じる */
export interface Invocation {
  ctx: AppContext;
  close(): Promise<void>;
}

function databaseUrl(env: Env): string {
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!url) throw new Error("HYPERDRIVE バインディングか DATABASE_URL のどちらかが必要です");
  return url;
}

export async function buildInvocation(env: Env): Promise<Invocation> {
  const secret = env.TOKEN_SECRET;
  if (!secret || secret.length < 32) throw new Error("TOKEN_SECRET は 32 文字以上にしてください");
  if (!env.PUBLIC_BASE_URL) throw new Error("PUBLIC_BASE_URL が設定されていません");
  // Hyperdrive が接続をまとめるので、こちらの接続は少なくてよい
  const db: ClosableDb = pgDb(databaseUrl(env), { max: 3 });
  const publicBaseUrl = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const region = env.AWS_REGION ?? "ap-northeast-1";
  const aws =
    env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? awsClient({ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, region })
      : undefined;
  const useSes = env.MAIL_PROVIDER !== "console";
  if (useSes && !aws) {
    await db.end();
    throw new Error("AWS_ACCESS_KEY_ID と AWS_SECRET_ACCESS_KEY が必要です（送らずに試すなら MAIL_PROVIDER=console）");
  }
  try {
    const ctx: AppContext = {
      db,
      provider: useSes && aws ? new SesHttpProvider(aws, region, env.SES_CONFIGURATION_SET ?? "tsuzuri") : new ConsoleProvider(),
      ...(aws ? { identityStatus: sesHttpIdentityStatus(aws, region) } : {}),
      publicBaseUrl,
      secret,
      settings: await loadSettings(db, settingsFromEnv(env as unknown as NodeJS.ProcessEnv)),
      ...(env.FILES ? { storage: new R2FileStorage(env.FILES, publicBaseUrl, secret) } : {}),
      ...(env.ADMIN_PASSWORD_HASH && env.ADMIN_TOTP_SECRET
        ? { admin: { passwordHash: env.ADMIN_PASSWORD_HASH, totpSecret: env.ADMIN_TOTP_SECRET } }
        : {}),
      now: () => new Date(),
    };
    return { ctx, close: () => db.end().catch(() => undefined) };
  } catch (e) {
    await db.end().catch(() => undefined);
    throw e;
  }
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/** SES の送信レート（通/秒）から、1 通ごとの間隔（ミリ秒）を決める。VPS 版と同じく 1 割の余裕を持たせる */
export function sendInterval(env: Env): number {
  const rate = Math.max(0.1, Number(env.MAX_SEND_RATE ?? 1) || 1);
  return Math.ceil((1000 / rate) * 1.1);
}

/** 渡した id を順に送る。deadline（ミリ秒の時刻）を過ぎたら残りは次回に回す。送った数を返す */
export async function sendIds(ctx: AppContext, ids: readonly string[], interval: number, deadline: number): Promise<number> {
  let sent = 0;
  for (const id of ids) {
    if (Date.now() >= deadline) break;
    const started = Date.now();
    try {
      const outcome = await sendMessage(ctx, id);
      if (outcome === "sent") sent++;
      else if (outcome !== "not-queued") log("send outcome", { id, outcome });
    } catch (e) {
      log("send error", { id, error: e instanceof Error ? e.message : String(e) });
    }
    const wait = interval - (Date.now() - started);
    if (wait > 0) await sleep(wait);
  }
  return sent;
}

/** 毎分の処理 */
export async function everyMinute(ctx: AppContext, env: Env, started = Date.now()): Promise<Record<string, number>> {
  const budgetMs = Math.min(55, Math.max(5, Number(env.SEND_BUDGET_SECONDS ?? 45) || 45)) * 1000;
  const deadline = started + budgetMs;
  const summary: Record<string, number> = {};

  await refreshSettings(ctx);
  summary.automations = (await runAutomations(ctx)).ran;
  summary.steps = (await scheduleDueSteps(ctx)).length;
  summary.broadcasts = (await launchDueBroadcasts(ctx)).length;
  // 会員サイト連携：タグが変わった読者を送る（失敗しても配信は止めない）
  summary.members = (await syncMembers(ctx).catch(() => ({ sent: 0 }))).sent;

  // SES のバウンス・苦情（SNS → SQS）。配信停止を送信より先に反映するため、送る前に取り込む
  summary.sesEvents = await drainSesEvents(ctx, env, started + budgetMs / 3);

  const interval = sendInterval(env);
  summary.sent = 0;
  while (Date.now() < deadline) {
    await refreshSettings(ctx);
    const ids = await dueQueuedMessages(ctx, 50);
    if (ids.length === 0) break;
    summary.sent += await sendIds(ctx, ids, interval, deadline);
  }

  const stuck = await stuckSendingCount(ctx);
  if (stuck > 0) log("warning: messages stuck in sending", { count: stuck });
  return summary;
}

/** SQS に溜まった SES のイベントを処理する。deadline まで、または空になるまで */
async function drainSesEvents(ctx: AppContext, env: Env, deadline: number): Promise<number> {
  if (!env.SES_EVENTS_QUEUE_URL || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return 0;
  const sqs = new SqsHttp(
    awsClient({ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, region: env.AWS_REGION ?? "ap-northeast-1" }),
    env.SES_EVENTS_QUEUE_URL,
  );
  let handled = 0;
  try {
    while (Date.now() < deadline) {
      const messages = await sqs.receive(10);
      if (messages.length === 0) break;
      for (const m of messages) {
        const event = parseSesEventBody(m.body);
        if (event) {
          const outcome = await handleSesEvent(ctx, event);
          if (outcome !== "delivered" && outcome !== "ignored") log("ses event", { outcome });
        } else {
          // 読めないメッセージも消す（同じものを何度も処理しないため）
          log("warning: unreadable SES event message");
        }
        await sqs.delete(m.receiptHandle);
        handled++;
      }
    }
  } catch (e) {
    log("ses events error", { error: e instanceof Error ? e.message : String(e) });
  }
  return handled;
}

/** 毎晩の処理 */
export async function nightly(ctx: AppContext, env: Env): Promise<void> {
  log("scores", { ...(await recomputeAllScores(ctx)) });
  if (env.BACKUPS) {
    const day = new Date(ctx.now().getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
    const counts = await exportAll(ctx.db, r2BackupWriter(env.BACKUPS, day), ctx.now());
    const removed = await pruneR2Backups(env.BACKUPS, Number(env.BACKUP_KEEP_DAYS ?? 30), ctx.now());
    log("backup", { ...counts, removedDays: removed });
  }
  log("pruned", { ...(await pruneOldData(ctx.db, ctx.now())) });
}
