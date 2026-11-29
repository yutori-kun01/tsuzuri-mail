import { base32Decode, generateTotpSecret, hashPassword, totp } from "@tsuzuri/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminPathProblem, generateAdminPath, setAdminBase } from "../src/admin/paths.js";
import { createApp } from "../src/http/app.js";
import { createEnv, type TestEnv } from "./helpers.js";

const BASE = "/tsuzuri-platen-R7k2mQ9xLpWd";
const HOST = "https://mail.example.com";
const PASSWORD = "correct horse battery staple";
const totpSecret = generateTotpSecret();
let env: TestEnv;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  setAdminBase(BASE);
  env = await createEnv();
  env.ctx.admin = { passwordHash: hashPassword(PASSWORD), totpSecret };
  app = createApp(async () => env.ctx, { enqueue: async () => {}, rateLimit: true });
  const db = env.ctx.db;
  // 一覧から詳細の画面へたどれるように、ひととおりのデータを作る
  const [seq] = await db.query<{ id: string }>("INSERT INTO sequences (slug, name, status) VALUES ('s', 'シナリオ', 'active') RETURNING id");
  await db.query("INSERT INTO sequence_steps (sequence_id, position, subject, body_markdown) VALUES ($1, 1, '件名', '本文')", [seq!.id]);
  await db.query("INSERT INTO forms (slug, name, consent_text_version, sequence_id) VALUES ('f', 'フォーム', 'v1', $1)", [seq!.id]);
  await db.query("INSERT INTO broadcasts (subject, body_markdown, segment_definition, status) VALUES ('号', '本文', '{\"type\":\"all\"}', 'draft')");
  await db.query("INSERT INTO tags (name, category) VALUES ('タグ', 'cust')");
  await db.query("INSERT INTO products (code, name) VALUES ('p', '商品')");
  const [c] = await db.query<{ id: string }>("INSERT INTO contacts (status) VALUES ('active') RETURNING id");
  await db.query("INSERT INTO channels (contact_id, kind, address) VALUES ($1, 'email', 'reader@example.com')", [c!.id]);
});
afterAll(() => setAdminBase(undefined));

async function login(): Promise<string> {
  const res = await app.request(`${HOST}${BASE}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({ password: PASSWORD, code: totp(base32Decode(totpSecret), env.ctx.now()) }).toString(),
  });
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(BASE);
  const cookie = res.headers.get("set-cookie") ?? "";
  expect(cookie).toContain(`Path=${BASE}`);
  return cookie.split(";")[0]!;
}

describe("管理画面のパスを変えたとき", () => {
  it("新しいパスで動き、/admin は無い（読者向けのページは今までどおり）", async () => {
    expect((await app.request(`${HOST}/admin/login`)).status).toBe(404);
    expect((await app.request(`${HOST}${BASE}`)).headers.get("location")).toBe(`${BASE}/login`);
    expect((await app.request(`${HOST}${BASE}/login`)).status).toBe(200);
    expect((await app.request(`${HOST}/f/f`)).status).toBe(200);
  });

  it("全部の画面をたどっても、リンク・送り先・スクリプトに /admin が残っていない", async () => {
    const cookie = await login();
    const seen = new Set<string>();
    const queue = [BASE];
    const leftovers: string[] = [];
    while (queue.length && seen.size < 120) {
      const path = queue.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const res = await app.request(`${HOST}${path}`, { headers: { cookie } });
      const loc = res.headers.get("location");
      if (loc?.startsWith("/admin")) leftovers.push(`${path} → ${loc}`);
      if (!(res.headers.get("content-type") ?? "").includes("text/html")) continue;
      const html = await res.text();
      // 関数の中身がそのまま埋め込まれていないか（読み込み時に作る文字列にパスを入れた場合など）
      if (html.includes("${A()}") || html.includes("=> `")) leftovers.push(`${path}: 関数の中身が出ている`);
      for (const m of html.matchAll(/["'(=]\/admin(?=[/"'?#)]|$)/g)) leftovers.push(`${path}: …${html.slice(Math.max(0, m.index! - 30), m.index! + 30)}…`);
      for (const m of html.matchAll(/(?:href|action|src|hx-get|hx-post)="([^"]+)"/g)) {
        const u = m[1]!.replace(/&amp;/g, "&").split("#")[0]!;
        if (u.startsWith(`${BASE}`) && !u.includes("/delete") && !u.endsWith(".tzb")) queue.push(u.split("?")[0]!);
      }
    }
    expect(seen.size).toBeGreaterThan(20);
    expect(leftovers).toEqual([]);
  });

  it("ログインの回数制限も新しいパスに効く", async () => {
    const post = () =>
      app.request(`${HOST}${BASE}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", "x-forwarded-for": "client-z" },
        body: "password=x&code=000000",
      });
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await post()).status;
    expect(last).toBe(429);
  });
});

describe("管理画面のパスを作る", () => {
  it("つづりらしい言葉＋英数字 12 文字。読者向けのパスとは重ならない", () => {
    for (let i = 0; i < 50; i++) {
      const p = generateAdminPath();
      expect(p).toMatch(/^\/tsuzuri-[a-z]+-[A-Za-z0-9]{12}$/);
      expect(adminPathProblem(p)).toBeUndefined();
    }
    expect(adminPathProblem("/u")).toBeDefined();
    expect(adminPathProblem("/api")).toBeDefined();
    expect(adminPathProblem("admin")).toBeDefined();
    expect(adminPathProblem("/a/b")).toBeDefined();
    expect(() => setAdminBase("/f")).toThrow();
  });
});
