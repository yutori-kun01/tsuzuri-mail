import { base32Decode, generateTotpSecret, hashPassword, totp } from "@tsuzuri/core";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rewriteAdminText, validAdminPath } from "../src/http/admin-path.js";
import { createApp } from "../src/http/app.js";
import { createEnv, type TestEnv } from "./helpers.js";

const PASSWORD = "correct horse battery staple";
const SECRET_PATH = "/k7-office-test";
const BASE = "https://mail.example.com";
let passwordHash: string;
const totpSecret = generateTotpSecret();

beforeAll(() => {
  passwordHash = hashPassword(PASSWORD);
});

let env: TestEnv;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  env = await createEnv();
  env.ctx.admin = { passwordHash, totpSecret };
  env.ctx.adminPath = SECRET_PATH;
  app = createApp(async () => env.ctx, { enqueue: async () => {} });
});

async function login(): Promise<string> {
  const body = new URLSearchParams({ password: PASSWORD, code: totp(base32Decode(totpSecret), env.ctx.now()) });
  const res = await app.request(`${BASE}${SECRET_PATH}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
    body: body.toString(),
  });
  expect(res.status).toBe(303);
  const set = res.headers.get("set-cookie") ?? "";
  expect(set).toContain(`Path=${SECRET_PATH}`);
  expect(set).not.toContain("Path=/admin");
  return set.split(";")[0]!;
}

describe("validAdminPath", () => {
  it("accepts long url-safe paths and rejects the rest", () => {
    expect(validAdminPath("/k7-office-test")).toBe("/k7-office-test");
    expect(validAdminPath("/k7-office-test/")).toBe("/k7-office-test");
    expect(validAdminPath(undefined)).toBeUndefined();
    expect(validAdminPath("/admin")).toBeUndefined();
    expect(validAdminPath("/short")).toBeUndefined();
    expect(validAdminPath("/has space here")).toBeUndefined();
    expect(validAdminPath("/a/b/c/d/e/f")).toBeUndefined();
  });
});

describe("rewriteAdminText", () => {
  it("rewrites admin links but not unrelated paths", () => {
    const out = rewriteAdminText(
      `<a href="/admin/readers">x</a> <form action='/admin/login'> ${BASE}/admin/x fetch(\`/admin/passkeys\`) /foo/admin https://other.example/admin /administer "/admin"`,
      SECRET_PATH,
      BASE,
    );
    expect(out).toContain(`href="${SECRET_PATH}/readers"`);
    expect(out).toContain(`action='${SECRET_PATH}/login'`);
    expect(out).toContain(`${BASE}${SECRET_PATH}/x`);
    expect(out).toContain(`fetch(\`${SECRET_PATH}/passkeys\`)`);
    expect(out).toContain(`"${SECRET_PATH}"`);
    expect(out).toContain("/foo/admin");
    expect(out).toContain("https://other.example/admin");
    expect(out).toContain("/administer");
  });
});

describe("custom admin path", () => {
  it("hides /admin", async () => {
    expect((await app.request(`${BASE}/admin`)).status).toBe(404);
    expect((await app.request(`${BASE}/admin/login`)).status).toBe(404);
    const post = await app.request(`${BASE}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      body: new URLSearchParams({ password: PASSWORD, code: "000000" }).toString(),
    });
    expect(post.status).toBe(404);
  });

  it("serves the admin under the configured path with rewritten links", async () => {
    const res = await app.request(`${BASE}${SECRET_PATH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${SECRET_PATH}/login`);
    const page = await app.request(`${BASE}${SECRET_PATH}/login`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`${SECRET_PATH}/login`);
    expect(html).not.toMatch(/["'`]\/admin[/"'?]/);
  });

  it("logs in and opens admin pages", async () => {
    const cookie = await login();
    const home = await app.request(`${BASE}${SECRET_PATH}`, { headers: { cookie } });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).not.toMatch(/(href|action)=["']\/admin/);
    expect(html).toContain(`href="${SECRET_PATH}/`);
  });

  it("keeps every linked admin page on the configured path", async () => {
    const cookie = await login();
    const seen = new Set<string>();
    const queue = [SECRET_PATH];
    while (queue.length && seen.size < 60) {
      const path = queue.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const res = await app.request(`${BASE}${path}`, { headers: { cookie } });
      expect(res.status, path).toBeLessThan(500);
      if (!(res.headers.get("content-type") ?? "").includes("html")) continue;
      const html = await res.text();
      expect(html, path).not.toMatch(/(href|action|src)=["']\/admin/);
      for (const m of html.matchAll(/href="([^"#?]+)"/g)) if (m[1]!.startsWith(SECRET_PATH) && !m[1]!.includes("logout")) queue.push(m[1]!);
    }
    expect(seen.size).toBeGreaterThan(10);
  });

  it("serves the home screen icon and manifest under the configured path without login", async () => {
    const icon = await app.request(`${BASE}${SECRET_PATH}/assets/apple-touch-icon.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await icon.arrayBuffer());
    expect([...bytes.slice(1, 4)].map((b) => String.fromCharCode(b)).join("")).toBe("PNG");
    const res = await app.request(`${BASE}${SECRET_PATH}/manifest.webmanifest`);
    expect(res.status).toBe(200);
    const manifest = (await res.json()) as { start_url: string; scope: string; icons: { src: string }[] };
    expect(manifest.start_url).toBe(SECRET_PATH);
    expect(manifest.scope).toBe(SECRET_PATH);
    for (const i of manifest.icons) expect(i.src.startsWith(`${SECRET_PATH}/assets/`)).toBe(true);
    const login = await (await app.request(`${BASE}${SECRET_PATH}/login`)).text();
    expect(login).toContain(`rel="apple-touch-icon" href="${SECRET_PATH}/assets/apple-touch-icon.png"`);
    expect(login).toContain(`rel="manifest" href="${SECRET_PATH}/manifest.webmanifest"`);
  });

  it("leaves public pages alone", async () => {
    expect((await app.request(`${BASE}/health`)).status).toBe(200);
  });

  it("falls back to /admin when the path is invalid", async () => {
    env.ctx.adminPath = "/bad";
    const res = await app.request(`${BASE}/admin`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin/login");
  });
});
