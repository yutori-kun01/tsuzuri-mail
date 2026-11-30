import { Hono } from "hono";
import type { AppContext } from "../context.js";

/**
 * 管理画面の URL を /admin 以外（推測されにくいパス）に変える。
 * 中の画面は /admin のまま作り、入口で次のように読み替える。
 * - 設定したパス（例 /k7-office）宛て → /admin に読み替えて中へ渡し、応答の中の /admin を設定したパスに戻す
 * - /admin 宛て → 「見つからない」にする（管理画面があることを知らせない）
 * パスは英数字・ハイフン・アンダースコアで 8〜64 文字。条件に合わなければ設定しなかったものとして /admin のまま動かす。
 */
export const ADMIN_PATH_PATTERN = /^\/[A-Za-z0-9_-]{8,64}$/;

export function validAdminPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const p = path.replace(/\/+$/, "");
  if (!ADMIN_PATH_PATTERN.test(p) || p === "/admin") return undefined;
  return p;
}

const isUnder = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** 本文の中の /admin を書き換える型（HTML・スクリプト・JSON） */
const REWRITE_TYPES = /^(text\/html|text\/javascript|application\/javascript|application\/json|application\/manifest\+json)/i;

export function rewriteAdminText(text: string, adminPath: string, origin: string): string {
  // 絶対 URL（https://host/admin…）と、属性・文字列の先頭にある /admin… だけを変える。
  // 「/foo/admin」や「https://別のサイト/admin」は変えない
  return text
    .split(`${origin}/admin`)
    .join(`${origin}${adminPath}`)
    .replace(/(^|[^A-Za-z0-9_.\-/:])\/admin(?=$|[/"'?#&\s`)<;,])/g, (_m, pre: string) => `${pre}${adminPath}`);
}

async function rewriteResponse(res: Response, adminPath: string, origin: string): Promise<Response> {
  const headers = new Headers(res.headers);
  const location = headers.get("location");
  if (location) headers.set("location", rewriteAdminText(location, adminPath, origin));
  const cookies = res.headers.getSetCookie();
  if (cookies.length) {
    headers.delete("set-cookie");
    for (const c of cookies) headers.append("set-cookie", c.replace(/;\s*Path=\/admin(?=;|$)/i, `; Path=${adminPath}`));
  }
  const type = headers.get("content-type") ?? "";
  if (!res.body || !REWRITE_TYPES.test(type)) return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  const text = rewriteAdminText(await res.text(), adminPath, origin);
  headers.delete("content-length");
  return new Response(text, { status: res.status, statusText: res.statusText, headers });
}

export function withAdminPath(inner: Hono, getCtx: () => Promise<AppContext>): Hono {
  const outer = new Hono();
  outer.all("*", async (c) => {
    const adminPath = validAdminPath(await getCtx().then((ctx) => ctx.adminPath).catch(() => undefined));
    if (!adminPath) return inner.fetch(c.req.raw, c.env);
    const url = new URL(c.req.url);
    if (isUnder(url.pathname, "/admin")) {
      url.pathname = "/__not_found";
      return inner.fetch(new Request(url, { method: "GET", headers: c.req.raw.headers }), c.env);
    }
    if (!isUnder(url.pathname, adminPath)) return inner.fetch(c.req.raw, c.env);
    url.pathname = `/admin${url.pathname.slice(adminPath.length)}`;
    const method = c.req.method;
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.raw.arrayBuffer();
    const res = await inner.fetch(new Request(url, { method, headers: c.req.raw.headers, ...(body ? { body } : {}) }), c.env);
    return rewriteResponse(res, adminPath, url.origin);
  });
  return outer;
}
