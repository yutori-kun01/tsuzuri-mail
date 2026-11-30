import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { awsClient, SesHttpProvider, sesHttpIdentityStatus, SqsHttp } from "../src/cloudflare/aws.js";
import type { Env, R2Bucket, R2ObjectBody, RateLimiter } from "../src/cloudflare/bindings.js";
import { cloudflareRateLimit } from "../src/cloudflare/ratelimit.js";
import { pruneR2Backups, r2BackupWriter, R2FileStorage } from "../src/cloudflare/storage.js";
import { adminCredentials, continueScores, everyMinute, nightly, planLimits, sendInterval } from "../src/cloudflare/jobs.js";
import { importContacts } from "../src/services/import.js";
import { createEnv, type TestEnv } from "./helpers.js";

const aws = awsClient({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-example", region: "ap-northeast-1" });

function fakeFetch(respond: (req: Request) => Response) {
  const calls: { req: Request; body: string }[] = [];
  const doFetch = async (req: Request) => {
    calls.push({ req, body: await req.clone().text() });
    return respond(req);
  };
  return { calls, doFetch };
}

const message = {
  idempotencyKey: "k1",
  to: "reader@example.com",
  from: { address: "info@ml.example.com", name: "つづり通信" },
  subject: "件名",
  html: "<p>本文</p>",
  text: "本文",
  headers: { "List-Unsubscribe": "<https://mail.example.com/u/x>" },
  tags: { message_id: "m-1" },
};

describe("SesHttpProvider", () => {
  it("SES v2 の SendEmail を署名付きで呼び、MessageId を返す", async () => {
    const f = fakeFetch(() => Response.json({ MessageId: "ses-123" }));
    const p = new SesHttpProvider(aws, "ap-northeast-1", "tsuzuri", f.doFetch);
    expect(await p.send(message)).toEqual({ providerMessageId: "ses-123" });
    const { req, body } = f.calls[0]!;
    expect(req.url).toBe("https://email.ap-northeast-1.amazonaws.com/v2/email/outbound-emails");
    expect(req.method).toBe("POST");
    expect(req.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-northeast-1\/ses\/aws4_request/);
    const json = JSON.parse(body);
    expect(json.FromEmailAddress).toBe("=?UTF-8?B?44Gk44Gl44KK6YCa5L+h?= <info@ml.example.com>");
    expect(json.ConfigurationSetName).toBe("tsuzuri");
    expect(json.Content.Simple.Headers).toEqual([{ Name: "List-Unsubscribe", Value: "<https://mail.example.com/u/x>" }]);
    expect(json.EmailTags).toEqual([{ Name: "message_id", Value: "m-1" }]);
  });

  it("エラー応答は種類が分かる例外にする（送信側で再試行させる）", async () => {
    const f = fakeFetch(
      () =>
        new Response(JSON.stringify({ message: "Maximum sending rate exceeded." }), {
          status: 400,
          headers: { "x-amzn-errortype": "TooManyRequestsException:http://internal" },
        }),
    );
    const p = new SesHttpProvider(aws, "ap-northeast-1", "tsuzuri", f.doFetch);
    await expect(p.send(message)).rejects.toMatchObject({ name: "TooManyRequestsException" });
  });
});

describe("sesHttpIdentityStatus", () => {
  it("ID の状態を読む。無いときは found: false", async () => {
    const ok = fakeFetch(() =>
      Response.json({ VerifiedForSendingStatus: true, DkimAttributes: { Status: "SUCCESS", Tokens: ["a", "b"] } }),
    );
    expect(await sesHttpIdentityStatus(aws, "ap-northeast-1", ok.doFetch)("ml.example.com")).toEqual({
      found: true,
      verified: true,
      dkimStatus: "SUCCESS",
      dkimTokens: ["a", "b"],
    });
    expect(ok.calls[0]!.req.url).toBe("https://email.ap-northeast-1.amazonaws.com/v2/email/identities/ml.example.com");
    const missing = fakeFetch(() => new Response("{}", { status: 404, headers: { "x-amzn-errortype": "NotFoundException" } }));
    expect(await sesHttpIdentityStatus(aws, "ap-northeast-1", missing.doFetch)("x.example.com")).toEqual({ found: false });
  });
});

describe("SqsHttp", () => {
  it("AWS JSON プロトコルで受信と削除をする", async () => {
    const url = "https://sqs.ap-northeast-1.amazonaws.com/123456789012/SesEvents";
    const f = fakeFetch((req) =>
      req.headers.get("x-amz-target") === "AmazonSQS.ReceiveMessage"
        ? Response.json({ Messages: [{ Body: "{}", ReceiptHandle: "rh-1" }] })
        : Response.json({}),
    );
    const sqs = new SqsHttp(aws, url, f.doFetch);
    expect(await sqs.receive()).toEqual([{ body: "{}", receiptHandle: "rh-1" }]);
    await sqs.delete("rh-1");
    expect(f.calls.map((c) => c.req.url)).toEqual(["https://sqs.ap-northeast-1.amazonaws.com/", "https://sqs.ap-northeast-1.amazonaws.com/"]);
    expect(JSON.parse(f.calls[0]!.body)).toEqual({ QueueUrl: url, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 });
    expect(JSON.parse(f.calls[1]!.body)).toEqual({ QueueUrl: url, ReceiptHandle: "rh-1" });
    expect(f.calls[1]!.req.headers.get("content-type")).toBe("application/x-amz-json-1.0");
  });
});

/** R2 のうち、使う部分だけのメモリ実装 */
function memoryR2(): R2Bucket & { keys(): string[] } {
  const data = new Map<string, Uint8Array>();
  const toBytes = (v: unknown) =>
    typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer);
  return {
    keys: () => [...data.keys()].sort(),
    async get(key) {
      const b = data.get(key);
      if (!b) return null;
      return { body: new Response(b as Uint8Array<ArrayBuffer>).body!, size: b.byteLength, httpEtag: '"e"' } satisfies R2ObjectBody;
    },
    async put(key, value) {
      data.set(key, toBytes(value));
      return {};
    },
    async list(o = {}) {
      const keys = [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort();
      if (!o.delimiter) return { objects: keys.map((key) => ({ key })), delimitedPrefixes: [], truncated: false };
      const prefixes = new Set<string>();
      const objects: { key: string }[] = [];
      for (const k of keys) {
        const rest = k.slice((o.prefix ?? "").length);
        const i = rest.indexOf(o.delimiter);
        if (i >= 0) prefixes.add((o.prefix ?? "") + rest.slice(0, i + 1));
        else objects.push({ key: k });
      }
      return { objects, delimitedPrefixes: [...prefixes], truncated: false };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
}

describe("R2FileStorage", () => {
  const secret = "s".repeat(40);

  it("署名付きリンクで R2 のファイルを開く。期限切れや別の鍵では開けない", async () => {
    const r2 = memoryR2();
    await r2.put("magnets/seo.pdf", "PDF");
    let now = new Date("2026-11-29T00:00:00Z");
    const storage = new R2FileStorage(r2, "https://mail.example.com", secret, () => now);
    const link = await storage.downloadUrl("magnets/seo.pdf");
    expect(link).toMatch(/^https:\/\/mail\.example\.com\/files\//);
    const token = link.split("/files/")[1]!;

    const file = await storage.openByToken(token);
    expect(file?.name).toBe("seo.pdf");
    expect(file?.size).toBe(3);
    expect(await new Response(file!.body).text()).toBe("PDF");

    expect(await new R2FileStorage(r2, "https://mail.example.com", "x".repeat(40), () => now).openByToken(token)).toBeUndefined();
    now = new Date(now.getTime() + 11 * 60_000);
    expect(await storage.openByToken(token)).toBeUndefined();
  });

  it("「..」を含むキーは開かない", async () => {
    const storage = new R2FileStorage(memoryR2(), "https://mail.example.com", secret);
    const token = (await storage.downloadUrl("../secret.txt")).split("/files/")[1]!;
    expect(storage.resolveToken(token)).toBeUndefined();
  });
});

describe("R2 のバックアップ", () => {
  it("日付ごとに書き、古い日付を消す", async () => {
    const r2 = memoryR2();
    await r2BackupWriter(r2, "2026-10-01").write("contacts", "{}\n");
    await r2BackupWriter(r2, "2026-11-28").write("contacts", "{}\n");
    expect(r2.keys()).toEqual(["daily/2026-10-01/contacts.ndjson.gz", "daily/2026-11-28/contacts.ndjson.gz"]);
    expect(await pruneR2Backups(r2, 30, new Date("2026-11-29T00:00:00Z"))).toBe(1);
    expect(r2.keys()).toEqual(["daily/2026-11-28/contacts.ndjson.gz"]);
  });
});

describe("cloudflareRateLimit", () => {
  it("ルールに合うリクエストだけ、IP ごとにバインディングで数える", async () => {
    const seen: string[] = [];
    const limiter = (allow: boolean): RateLimiter => ({
      async limit({ key }) {
        seen.push(key);
        return { success: allow };
      },
    });
    const env = { RL_SIGNUP: limiter(false), RL_ALL: limiter(true) } as unknown as Env;
    const app = new Hono();
    app.use("*", cloudflareRateLimit(env));
    app.all("*", (c) => c.text("ok"));

    const get = await app.request("/f/seo", { headers: { "cf-connecting-ip": "203.0.113.1" } });
    expect(get.status).toBe(200);
    const post = await app.request("/f/seo", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.1" } });
    expect(post.status).toBe(429);
    expect(seen).toEqual(["all:203.0.113.1", "signup:203.0.113.1"]);
  });
});

describe("everyMinute", () => {
  let env: TestEnv;
  beforeEach(async () => {
    env = await createEnv();
  });

  it("送信待ちのメールを、送信レートの間隔を空けて送る", async () => {
    const { ctx } = env;
    await importContacts(ctx.db, "email\na@example.com\nb@example.com\n", { label: "x", evidence: "e" });
    const contacts = await ctx.db.query<{ id: string; ch: string }>(
      "SELECT c.id, ch.id AS ch FROM contacts c JOIN channels ch ON ch.contact_id = c.id ORDER BY c.id",
    );
    await ctx.db.query(
      "INSERT INTO broadcasts (id, subject, body_markdown, status) VALUES ('00000000-0000-0000-0000-0000000000b1', 's', 'b', 'sent')",
    );
    for (const [i, c] of contacts.entries()) {
      await ctx.db.query(
        `INSERT INTO messages (idempotency_key, contact_id, channel_id, broadcast_id, provider, kind)
         VALUES ($1, $2, $3, '00000000-0000-0000-0000-0000000000b1', 'memory', 'broadcast')`,
        [`bc:${i}`, c.id, c.ch],
      );
    }
    const cfEnv = { MAX_SEND_RATE: "100", SEND_BUDGET_SECONDS: "10" } as unknown as Env;
    const summary = await everyMinute(ctx, cfEnv);
    expect(summary.sent).toBe(2);
    expect(env.provider.sent).toHaveLength(2);
    // もう送るものが無ければ何もしない
    expect((await everyMinute(ctx, cfEnv)).sent).toBe(0);
  });

  it("MAX_SENDS_PER_RUN を超えた分は次の回に送る", async () => {
    const { ctx } = env;
    await importContacts(ctx.db, "email\na@example.com\nb@example.com\nc@example.com\n", { label: "x", evidence: "e" });
    const contacts = await ctx.db.query<{ id: string; ch: string }>(
      "SELECT c.id, ch.id AS ch FROM contacts c JOIN channels ch ON ch.contact_id = c.id ORDER BY c.id",
    );
    await ctx.db.query(
      "INSERT INTO broadcasts (id, subject, body_markdown, status) VALUES ('00000000-0000-0000-0000-0000000000b1', 's', 'b', 'sent')",
    );
    for (const [i, c] of contacts.entries()) {
      await ctx.db.query(
        `INSERT INTO messages (idempotency_key, contact_id, channel_id, broadcast_id, provider, kind)
         VALUES ($1, $2, $3, '00000000-0000-0000-0000-0000000000b1', 'memory', 'broadcast')`,
        [`bc:${i}`, c.id, c.ch],
      );
    }
    const cfEnv = { MAX_SEND_RATE: "100", SEND_BUDGET_SECONDS: "10", MAX_SENDS_PER_RUN: "2" } as unknown as Env;
    expect((await everyMinute(ctx, cfEnv)).sent).toBe(2);
    expect((await everyMinute(ctx, cfEnv)).sent).toBe(1);
    expect(env.provider.sent).toHaveLength(3);
  });

  it("SCORE_BATCH_PER_RUN があると、毎晩は始めるだけで、毎分少しずつスコアを計算する", async () => {
    const { ctx } = env;
    await importContacts(ctx.db, "email\na@example.com\nb@example.com\nc@example.com\n", { label: "x", evidence: "e" });
    const cfEnv = { SCORE_BATCH_PER_RUN: "2" } as unknown as Env;
    // 始める前は何もしない
    expect(await continueScores(ctx, 2)).toBe(0);
    await nightly(ctx, cfEnv);
    const scored = async () =>
      (await ctx.db.query<{ n: number }>("SELECT count(DISTINCT contact_id)::int AS n FROM score_history"))[0]!.n;
    expect(await scored()).toBe(0);
    expect((await everyMinute(ctx, { ...cfEnv, SEND_BUDGET_SECONDS: "5" } as Env)).scored).toBe(2);
    expect(await scored()).toBe(2);
    expect(await continueScores(ctx, 2)).toBe(1);
    expect(await scored()).toBe(3);
    // 終わったら続きは無い
    expect(await ctx.db.query("SELECT * FROM job_cursors")).toEqual([]);
    expect(await continueScores(ctx, 2)).toBe(0);
  });

  it("WORKERS_PLAN で、少しずつ処理するか（無料）、まとめて処理するか（有料）を切り替える", () => {
    const env = (vars: Record<string, string>) => vars as unknown as Env;
    expect(planLimits(env({}))).toEqual({ plan: "free", sendsPerRun: 25, sesEventsPerRun: 9, scoreBatch: 20, passwordLogin: false, nightlyBackup: false });
    expect(planLimits(env({ WORKERS_PLAN: "paid" }))).toEqual({
      plan: "paid",
      sendsPerRun: Infinity,
      sesEventsPerRun: Infinity,
      scoreBatch: undefined,
      passwordLogin: true,
      nightlyBackup: true,
    });
    // 個別の設定はプランの既定より優先する
    expect(planLimits(env({ MAX_SENDS_PER_RUN: "10", SCORE_BATCH_PER_RUN: "5" }))).toMatchObject({ sendsPerRun: 10, scoreBatch: 5 });
    expect(planLimits(env({ WORKERS_PLAN: "paid", MAX_SENDS_PER_RUN: "100" })).sendsPerRun).toBe(100);
  });

  it("パスワードでのログインは有料プランだけ。それ以外はパスキーだけ", () => {
    const pw = { ADMIN_PASSWORD_HASH: "h", ADMIN_TOTP_SECRET: "t" };
    expect(adminCredentials({ ...pw, WORKERS_PLAN: "paid" } as unknown as Env)).toEqual({ admin: { passwordHash: "h", totpSecret: "t" } });
    expect(adminCredentials(pw as unknown as Env)).toEqual({ admin: {} });
    expect(adminCredentials({ WORKERS_PLAN: "paid" } as unknown as Env)).toEqual({ admin: {} });
  });

  it("有料プランでは、毎晩にスコアを全員分まとめて計算する", async () => {
    const { ctx } = env;
    await importContacts(ctx.db, "email\na@example.com\nb@example.com\nc@example.com\n", { label: "x", evidence: "e" });
    await nightly(ctx, { WORKERS_PLAN: "paid" } as unknown as Env);
    const [r] = await ctx.db.query<{ n: number }>("SELECT count(DISTINCT contact_id)::int AS n FROM score_history");
    expect(r!.n).toBe(3);
    expect(await ctx.db.query("SELECT * FROM job_cursors")).toEqual([]);
  });

  it("送信レートから間隔を決める", () => {
    expect(sendInterval({ MAX_SEND_RATE: "1" } as unknown as Env)).toBe(1100);
    expect(sendInterval({ MAX_SEND_RATE: "14" } as unknown as Env)).toBe(79);
    expect(sendInterval({} as unknown as Env)).toBe(1100);
  });
});
