import { base32Decode, generateTotpSecret, hashPassword, totp } from "@tsuzuri/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedCorsOrigins, linkUrl, readerPageUrl } from "../src/context.js";
import { createApp } from "../src/http/app.js";
import { buildSite, SITE_TARGETS } from "../src/site/build.js";
import { crc32, zipFiles } from "../src/site/zip.js";
import { createEnv, type TestEnv } from "./helpers.js";

const HOST = "https://mail.example.com";
const PASSWORD = "correct horse battery staple";
const totpSecret = generateTotpSecret();
let passwordHash: string;
beforeAll(() => {
  passwordHash = hashPassword(PASSWORD);
});

let env: TestEnv;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  env = await createEnv();
  env.ctx.admin = { passwordHash, totpSecret };
  app = createApp(async () => env.ctx, { enqueue: async () => {} });
});
afterEach(() => vi.unstubAllGlobals());

const post = (path: string, data: Record<string, string>, cookie: string) =>
  app.request(`${HOST}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams(data).toString(),
  });
async function login(): Promise<string> {
  const res = await app.request(`${HOST}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({ password: PASSWORD, code: totp(base32Decode(totpSecret), env.ctx.now()) }).toString(),
  });
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

/** ZIP の中のファイル名と中身（格納のみ）を読む */
function readZip(buf: Uint8Array): Record<string, string> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Record<string, string> = {};
  let p = 0;
  while (view.getUint32(p, true) === 0x04034b50) {
    const size = view.getUint32(p + 18, true);
    const nameLen = view.getUint16(p + 26, true);
    const name = new TextDecoder().decode(buf.subarray(p + 30, p + 30 + nameLen));
    const data = buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
    expect(crc32(data)).toBe(view.getUint32(p + 14, true));
    out[name] = new TextDecoder().decode(data);
    p += 30 + nameLen + size;
  }
  expect(view.getUint32(p, true)).toBe(0x02014b50);
  return out;
}

describe("本文のリンクの URL を管理画面から設定する", () => {
  it("設定が環境変数より優先され、本文のリンクのサイトは CORS に自動で入る", () => {
    env.ctx.linkBaseUrl = "https://env.example.com";
    expect(linkUrl(env.ctx, "/c/x")).toBe("https://env.example.com/c/x");
    env.ctx.settings.linkBaseUrl = "https://ml.example.com";
    expect(linkUrl(env.ctx, "/c/x")).toBe("https://ml.example.com/c/x");
    expect(readerPageUrl(env.ctx, "u", "t")).toBe("https://ml.example.com/u/t");
    env.ctx.settings.linkTokenInFragment = true;
    expect(readerPageUrl(env.ctx, "u", "t")).toBe("https://ml.example.com/u/#t");
    expect([...allowedCorsOrigins(env.ctx, ["https://other.example.com"])].sort()).toEqual(["https://ml.example.com", "https://other.example.com"]);
  });

  it("画面で保存でき、形の違う URL は断る", async () => {
    const cookie = await login();
    expect((await app.request(`${HOST}/admin/site`, { headers: { cookie } })).status).toBe(200);
    expect((await post("/admin/site", { linkBaseUrl: "http://ml.example.com" }, cookie)).headers.get("location")).toContain("err=");
    expect((await post("/admin/site", { linkBaseUrl: "https://ml.example.com/path" }, cookie)).headers.get("location")).toContain("err=");
    expect((await post("/admin/site", { linkBaseUrl: "https://ml.example.com", corsOrigins: "nope" }, cookie)).headers.get("location")).toContain("err=");
    const ok = await post("/admin/site", { linkBaseUrl: "https://ml.example.com/", linkTokenInFragment: "1", corsOrigins: "https://www.example.com" }, cookie);
    expect(ok.headers.get("location")).toContain("ok=");
    const [s] = await env.ctx.db.query<{ settings: Record<string, unknown> }>("SELECT settings FROM app_settings WHERE id = 1");
    expect(s!.settings).toMatchObject({ linkBaseUrl: "https://ml.example.com", linkTokenInFragment: true, corsOrigins: ["https://www.example.com"] });
    // CORS は DB の設定でも効く（再起動しなくてよい）
    const res = await app.request(`${HOST}/api/confirm`, { method: "POST", headers: { origin: "https://ml.example.com", "content-type": "application/json" }, body: "{}" });
    expect(res.headers.get("access-control-allow-origin")).toBe("https://ml.example.com");
    // 空にすると環境変数の値（無ければアプリの URL）に戻る
    await post("/admin/site", { linkBaseUrl: "" }, cookie);
    expect(linkUrl(env.ctx, "/x")).toBe(`${HOST}/x`);
  });

  it("置くファイルを zip でダウンロードできる（段階・置き場所の種類ごと）", async () => {
    const cookie = await login();
    for (const target of SITE_TARGETS) {
      const res = await app.request(`${HOST}/admin/site/download?stage=2&target=${target}`, { headers: { cookie } });
      expect(res.headers.get("content-type")).toBe("application/zip");
      const files = readZip(new Uint8Array(await res.arrayBuffer()));
      expect(Object.keys(files)).toContain("u/index.html");
      expect(files["README.txt"]).toContain(HOST);
    }
  });

  it("置いたファイルを確かめる（転送と、段階 2 のページ）", async () => {
    env.ctx.settings.linkBaseUrl = "https://ml.example.com";
    const pages = buildSite({ apiBase: HOST, stage: 2, target: "apache" });
    vi.stubGlobal("fetch", async (u: string) => (String(u).endsWith("/health") ? new Response("ok") : new Response(pages["u/index.html"])));
    const cookie = await login();
    const res = await post("/admin/site/check", {}, cookie);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("読者のページ（段階 2）：置かれています");
  });
});

describe("置き場所の種類ごとの転送の設定", () => {
  const api = "https://tsuzuri.example.workers.dev";
  it("nginx：POST は 307、段階 2 は古いリンクを # に移す", () => {
    const s1 = buildSite({ apiBase: api, stage: 1, target: "nginx" })["tsuzuri-nginx.conf"]!;
    expect(s1).toContain("if ($request_method = POST) { return 307 https://tsuzuri.example.workers.dev$request_uri; }");
    const s2 = buildSite({ apiBase: api, stage: 2, target: "nginx" })["tsuzuri-nginx.conf"]!;
    expect(s2).toContain("return 302 /$1/#$2;");
    // 本物の nginx で見つかった不具合：/u/ を開くと内部で /u/index.html を探し、それも古いリンクとして # に移していた
    expect(s2).toContain("location ~ ^/(confirm|u|p)/(?!index\\.html$)([^/]+)$");
  });
  it("段階 2 でも /health は Workers へ転送する（管理画面の「置いたファイルを確かめる」が使う）", () => {
    for (const t of SITE_TARGETS) {
      const files = buildSite({ apiBase: api, stage: 2, target: t });
      expect(Object.values(files).join("\n")).toMatch(/health/);
    }
  });
  it("Netlify・Cloudflare Pages と Vercel：メソッドで分けられないので、Workers へ送るものは 307", () => {
    const n = buildSite({ apiBase: api, stage: 2, target: "netlify" });
    expect(n._redirects).toContain(`/u/:token  ${api}/u/:token  307`);
    expect(n._headers).toContain("Referrer-Policy: no-referrer");
    const v = JSON.parse(buildSite({ apiBase: api, stage: 1, target: "vercel" })["vercel.json"]!) as { redirects: { statusCode: number }[] };
    expect(v.redirects[0]!.statusCode).toBe(307);
  });
  it("zip は格納のみで、日本語のファイル名も UTF-8 で入る", () => {
    const z = zipFiles({ "読んでね.txt": "こんにちは", "a/b.txt": "x" });
    expect(readZip(z)).toEqual({ "読んでね.txt": "こんにちは", "a/b.txt": "x" });
  });
});
