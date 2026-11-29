import { createHash } from "node:crypto";
import { createToken } from "@tsuzuri/core";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { readerPageUrl } from "../src/context.js";
import { subscribe } from "../src/services/subscription.js";
import { sendMessage } from "../src/services/sending.js";
import { buildReaderPages, buildSite, stage1Htaccess, stage2Htaccess } from "../src/site/build.js";
import { createEnv, type TestEnv } from "./helpers.js";

const SITE = "https://ml.example.com";
let env: TestEnv;
let app: ReturnType<typeof createApp>;
let kicked = 0;

beforeEach(async () => {
  env = await createEnv();
  kicked = 0;
  app = createApp(async () => env.ctx, { enqueue: async () => void kicked++, corsOrigins: [SITE] });
  await env.ctx.db.query("INSERT INTO forms (slug, name, consent_text_version) VALUES ('news', 'ニュースレター', 'v1')");
});

const api = (path: string, body: unknown, origin = SITE) =>
  app.request(`https://mail.example.com${path}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });

async function pendingReader(): Promise<{ contactId: string; confirmLink: string }> {
  const r = await subscribe(env.ctx, { formSlug: "news", email: "reader@example.com" });
  if (r.status !== "confirmation-sent") throw new Error(r.status);
  await sendMessage(env.ctx, r.messageId);
  const text = env.provider.sent.at(-1)!.text;
  return { contactId: r.contactId, confirmLink: /https:\/\/[^\s（）()]+\/confirm\/#?[A-Za-z0-9._-]+/.exec(text)![0] };
}

describe("段階 2：読者向けの API", () => {
  it("確認：トークンを本文で受け取り、登録を完了する", async () => {
    const { contactId, confirmLink } = await pendingReader();
    const token = confirmLink.slice(confirmLink.lastIndexOf("/") + 1).replace(/^#/, "");
    const res = await api("/api/confirm", { token });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(await res.json()).toMatchObject({ ok: true });
    expect(kicked).toBe(1);
    const [c] = await env.ctx.db.query<{ status: string }>("SELECT status FROM contacts WHERE id = $1", [contactId]);
    expect(c!.status).toBe("active");
    expect((await api("/api/confirm", { token: "nope" })).status).toBe(400);
  });

  it("配信停止と配信設定（ほかのトークンの用途では使えない）", async () => {
    const { contactId } = await pendingReader();
    await env.ctx.db.query("UPDATE contacts SET status = 'active' WHERE id = $1", [contactId]);
    await env.ctx.db.query("INSERT INTO topics (slug, name) VALUES ('main', '本誌')");
    const pref = createToken("preferences", contactId, env.ctx.secret);
    const got = (await (await api("/api/preferences/get", { token: pref })).json()) as { ok: boolean; topics: { id: string; subscribed: boolean }[] };
    expect(got.ok).toBe(true);
    expect(JSON.stringify(got)).not.toContain("reader@example.com");
    expect((await api("/api/preferences", { token: pref, topics: [], pause: 30 })).status).toBe(200);
    const [c] = await env.ctx.db.query<{ paused_until: Date | null }>("SELECT paused_until FROM contacts WHERE id = $1", [contactId]);
    expect(c!.paused_until).not.toBeNull();
    // 配信設定のトークンでは配信停止できない
    expect((await api("/api/unsubscribe", { token: pref })).status).toBe(400);
    expect((await api("/api/unsubscribe", { token: createToken("unsubscribe", contactId, env.ctx.secret) })).status).toBe(200);
    expect((await env.ctx.db.query<{ status: string }>("SELECT status FROM contacts WHERE id = $1", [contactId]))[0]!.status).toBe("unsubscribed");
  });

  it("許していないオリジンには、応答を読ませない（CORS の許可を返さない）", async () => {
    const res = await api("/api/confirm", { token: "x" }, "https://evil.example.com");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const pre = await app.request("https://mail.example.com/api/confirm", { method: "OPTIONS", headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(SITE);
  });

  it("フォームの定義を返す（受付中のものだけ）", async () => {
    const j = (await (await app.request("https://mail.example.com/api/forms/news")).json()) as { action: string; fields: unknown[] };
    expect(j.action).toBe("https://mail.example.com/f/news");
    expect((await app.request("https://mail.example.com/api/forms/none")).status).toBe(404);
  });

  it("LINK_TOKEN_IN_FRAGMENT：本文のリンクはトークンを # の後ろに入れる。ヘッダーはアプリへ直接", async () => {
    env.ctx.linkBaseUrl = SITE;
    env.ctx.linkTokenInFragment = true;
    expect(readerPageUrl(env.ctx, "u", "abc")).toBe(`${SITE}/u/#abc`);
    const { confirmLink } = await pendingReader();
    expect(confirmLink.startsWith(`${SITE}/confirm/#`)).toBe(true);
    // fragment は LINK_BASE_URL があるときだけ（アプリのページはパスで受けるため）
    delete env.ctx.linkBaseUrl;
    expect(readerPageUrl(env.ctx, "u", "abc")).toBe("https://mail.example.com/u/abc");
  });
});

describe("Xserver に置くファイル", () => {
  it("段階 1：POST は 307、それ以外は 302 で同じパスへ転送する（301 は使わない）", () => {
    const h = stage1Htaccess({ apiBase: "https://tsuzuri.example.workers.dev" });
    expect(h).toContain("RewriteCond %{REQUEST_METHOD} =POST\nRewriteRule ^(.*)$ https://tsuzuri.example.workers.dev/$1 [R=307,L]");
    expect(h).toContain("https://tsuzuri.example.workers.dev/$1 [R=302,L]");
    expect(h).not.toContain("R=301");
    expect(() => stage1Htaccess({ apiBase: "http://tsuzuri.example.workers.dev" })).toThrow();
    expect(() => stage1Htaccess({ apiBase: "https://x.example.workers.dev/path" })).toThrow();
  });

  it("段階 2：ページは外部を読み込まず、インラインのスクリプトはハッシュで許可する", () => {
    const files = buildReaderPages({ apiBase: "https://tsuzuri.example.workers.dev" });
    expect(Object.keys(files).sort()).toEqual(["confirm/index.html", "p/index.html", "u/index.html"]);
    expect(Object.keys(buildSite({ apiBase: "https://tsuzuri.example.workers.dev", stage: 2, target: "apache" })).sort()).toEqual([
      ".htaccess",
      "README.txt",
      "confirm/index.html",
      "p/index.html",
      "u/index.html",
    ]);
    for (const [name, html] of Object.entries(files)) {
      if (!name.endsWith(".html")) continue;
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect(html).not.toMatch(/<link[^>]+stylesheet/);
      const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
      const hash = createHash("sha256").update(script, "utf8").digest("base64");
      expect(html).toContain(`script-src &#39;sha256-${hash}&#39;`);
      expect(html).toContain("connect-src https://tsuzuri.example.workers.dev");
      expect(html).toContain('name="referrer" content="no-referrer"');
    }
    const h = stage2Htaccess({ apiBase: "https://tsuzuri.example.workers.dev" });
    expect(h).toContain("RewriteCond %{REQUEST_URI} !/index\\.html$\nRewriteRule ^(confirm|u|p)/([^/]+)$ /$1/#$2 [R=302,NE,L]");
    expect(h).toContain("[R=307,L]");
  });
});
