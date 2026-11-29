import type { Hono } from "hono";
import { hasSeparateLinkSite, linkBase, normalizeOrigin, refreshSettings, type AppContext, type AppSettings } from "../context.js";
import { buildSite, SITE_MARK, SITE_TARGETS, TARGET_LABEL, type SiteTarget } from "../site/build.js";
import { zipFiles } from "../site/zip.js";
import { audit } from "./auth.js";
import { back, flashFrom, one, readForm } from "./common.js";
import { icon } from "./icons.js";
import { A } from "./paths.js";
import { adminPage, h, pageHeader } from "./ui.js";

/**
 * 管理画面の「公開ページとドメイン」：メール本文のリンクの URL、# の形のリンク、ほかのサイトからの API の呼び出し（CORS）を設定し、
 * 本文のリンクのサイトに置くファイル一式（段階 1・2、置き場所の種類ごと）を zip でダウンロードする。
 * ここで入れた値は、環境変数（LINK_BASE_URL など）より優先する。ほかの人に渡すときも、ここだけで設定できるように。
 */

async function saveSettings(ctx: AppContext, patch: Partial<AppSettings>, remove: (keyof AppSettings)[]): Promise<void> {
  const [cur] = await ctx.db.query<{ settings: Record<string, unknown> }>("SELECT settings FROM app_settings WHERE id = 1");
  const merged: Record<string, unknown> = { ...(cur?.settings ?? {}), ...patch };
  for (const k of remove) delete merged[k];
  await ctx.db.query(
    "INSERT INTO app_settings (id, settings) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()",
    [JSON.stringify(merged)],
  );
  // 読み直しは今の設定を土台にするので、消した項目は先に外しておく
  for (const k of remove) delete ctx.settings[k];
  await refreshSettings(ctx);
}

export function registerSite(app: Hono, getCtx: () => Promise<AppContext>): void {
  app.get("/site", async (c) => {
    const ctx = await getCtx();
    const s = ctx.settings;
    const lb = linkBase(ctx);
    const separate = hasSeparateLinkSite(ctx);
    const fragment = s.linkTokenInFragment ?? ctx.linkTokenInFragment ?? false;
    const fromEnv = ctx.linkBaseUrl && !s.linkBaseUrl ? "（環境変数 LINK_BASE_URL の値）" : "";
    const downloads = (stage: 1 | 2) =>
      SITE_TARGETS.map(
        (t) => `<a class="btn sub" href="${A(`/site/download?stage=${stage}&target=${t}`)}">${icon("download", 14)}${h(TARGET_LABEL[t])}</a>`,
      ).join("");
    const body = `${pageHeader({ title: "公開ページとドメイン", desc: "メールの本文に入れるリンクの URL と、そのサイトに置くファイルを設定します。" })}
<section class="card"><h2 style="margin-top:0">いまの設定</h2>
<dl style="margin:0">
<dt class="muted">アプリの URL（フォームの送信先・ワンクリック配信停止・Webhook）</dt><dd style="margin:0 0 12px"><code>${h(ctx.publicBaseUrl)}</code></dd>
<dt class="muted">本文のリンクの URL</dt><dd style="margin:0 0 12px"><code>${h(lb)}</code>${h(fromEnv)}${separate ? "" : '<span class="muted">（アプリの URL のまま）</span>'}</dd>
<dt class="muted">確認・配信停止・配信設定のリンクの形</dt><dd style="margin:0 0 12px">${fragment && separate ? "<code>/u/#…</code>（静的なページ）" : "<code>/u/…</code>（アプリのページ、またはその転送）"}</dd>
<dt class="muted">管理画面の URL</dt><dd style="margin:0 0 12px"><code>${h(ctx.publicBaseUrl)}${h(A())}</code> <span class="muted">（ADMIN_PATH。Cloudflare Access はこのパスにかける）</span></dd>
</dl></section>

<form method="post" action="${A("/site")}" class="card"><h2 style="margin-top:0">本文のリンク</h2>
<label>本文のリンクの URL（例 https://mail.example.com。空ならアプリの URL）</label>
<input type="url" name="linkBaseUrl" value="${h(s.linkBaseUrl ?? "")}" placeholder="${h(ctx.linkBaseUrl ?? "https://mail.example.com")}">
<p class="muted">このサイトには、下のファイル一式（段階 1：転送だけ、または段階 2：読者のページ）を置いておく必要があります。置く前に変えると、新しいメールのリンクが開けなくなります。</p>
<label class="check"><input type="checkbox" name="linkTokenInFragment" value="1"${s.linkTokenInFragment ? " checked" : ""}>確認・配信停止・配信設定のリンクを <code>/u/#…</code> の形にする（段階 2 のページを置いてから）</label>
<label>ほかに API を呼んでよいサイト（任意。https://… を 1 行に 1 つ。本文のリンクのサイトは自動で入ります）</label>
<textarea name="corsOrigins" rows="2">${h((s.corsOrigins ?? []).join("\n"))}</textarea>
<div class="actions"><button type="submit">保存する</button></div></form>

<section class="card"><h2 style="margin-top:0">置くファイル</h2>
<p class="muted">本文のリンクのサイトに置くファイルを、置き場所の種類ごとにまとめてダウンロードできます（中の README.txt に置き方があります）。転送先はアプリの URL です。</p>
<h3>段階 1：転送だけ（すべてのリンクをアプリへ）</h3><div class="actions">${downloads(1)}</div>
<h3>段階 2：確認・配信停止・配信設定のページ ＋ 転送</h3><div class="actions">${downloads(2)}</div>
<form method="post" action="${A("/site/check")}" class="actions"><button type="submit" class="sub">${icon("link", 16)}置いたファイルを確かめる</button></form>
<p class="muted">本文のリンクのサイトを開いて、転送（段階 1）か、読者のページ（段階 2）が置かれているかを確かめます。</p></section>

<section class="card"><h2 style="margin-top:0">DNS の設定（どの DNS サービスでも同じ）</h2>
<ol class="muted" style="margin:0;padding-left:1.2em;line-height:1.9">
<li>本文のリンクに使うサブドメイン（例 mail）を、ファイルを置いたサーバーに向ける。サーバーの案内どおり、A／AAAA レコードか CNAME レコード</li>
<li>そのサブドメインに、ほかのレコード（MX・TXT など）がある場合は CNAME を置けない。A／AAAA を使う</li>
<li>送信ドメインの DKIM（<code>…._domainkey</code> の CNAME）・MAIL FROM（<code>bounce</code> の MX と TXT）・DMARC（<code>_dmarc</code> の TXT）には触れない</li>
<li>サーバーで https（無料の証明書など）を有効にしてから、ここに URL を入れる</li></ol></section>`;
    return c.html(adminPage({ title: "公開ページとドメイン", active: A("/site"), body, flash: flashFrom(c) }));
  });

  app.post("/site", async (c) => {
    const ctx = await getCtx();
    const f = await readForm(c);
    const raw = one(f, "linkBaseUrl").trim();
    const link = raw ? normalizeOrigin(raw) : undefined;
    if (raw && !link) return back(c, A("/site"), "err", "本文のリンクの URL は https://ホスト の形（パスなし）で入れてください");
    const origins: string[] = [];
    for (const line of one(f, "corsOrigins").split(/[\s,]+/).filter(Boolean)) {
      const o = normalizeOrigin(line);
      if (!o) return back(c, A("/site"), "err", `オリジンの形が正しくありません：${line}（https://ホスト の形）`);
      origins.push(o);
    }
    const fragment = one(f, "linkTokenInFragment") === "1";
    await saveSettings(
      ctx,
      { ...(link ? { linkBaseUrl: link } : {}), linkTokenInFragment: fragment, ...(origins.length ? { corsOrigins: [...new Set(origins)].slice(0, 10) } : {}) },
      [...(link ? [] : (["linkBaseUrl"] as const)), ...(origins.length ? [] : (["corsOrigins"] as const))],
    );
    await audit(ctx.db, "settings.site", undefined, { separate: hasSeparateLinkSite(ctx), fragment });
    const warn = fragment && !hasSeparateLinkSite(ctx) ? "（# の形は、本文のリンクを別のサイトにしたときだけ使われます）" : "";
    return back(c, A("/site"), "ok", `保存しました${warn}`);
  });

  app.get("/site/download", async (c) => {
    const ctx = await getCtx();
    const stage = c.req.query("stage") === "1" ? 1 : 2;
    const target = (SITE_TARGETS as readonly string[]).includes(c.req.query("target") ?? "") ? (c.req.query("target") as SiteTarget) : "apache";
    const files = buildSite({ apiBase: ctx.publicBaseUrl, stage, target });
    const zip = zipFiles(files, ctx.now());
    return new Response(zip, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="tsuzuri-site-stage${stage}-${target}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  });

  // 本文のリンクのサイトに、ファイルが置かれているかを確かめる
  app.post("/site/check", async (c) => {
    const ctx = await getCtx();
    if (!hasSeparateLinkSite(ctx)) return back(c, A("/site"), "err", "本文のリンクの URL が、アプリの URL のままです");
    const lb = linkBase(ctx);
    const results: string[] = [];
    try {
      // 段階 1・2 とも、/health はアプリへ転送される（リダイレクトをたどって "ok" が返れば転送が動いている）
      const health = await fetch(`${lb}/health`, { redirect: "follow" });
      results.push(health.ok && (await health.text()).trim() === "ok" ? "転送：動いています" : `転送：応答が違います（HTTP ${health.status}）`);
      const page = await fetch(`${lb}/u/`, { redirect: "manual" });
      const html = page.ok ? await page.text() : "";
      results.push(html.includes(SITE_MARK) ? "読者のページ（段階 2）：置かれています" : "読者のページ（段階 2）：見つかりません（段階 1 なら問題ありません）");
    } catch (e) {
      return back(c, A("/site"), "err", `開けませんでした：${e instanceof Error ? e.message : String(e)}`);
    }
    const fragment = ctx.settings.linkTokenInFragment ?? ctx.linkTokenInFragment ?? false;
    const bad = fragment && !results.some((r) => r.startsWith("読者のページ（段階 2）：置かれています"));
    return back(c, A("/site"), bad ? "err" : "ok", `${results.join("／")}${bad ? "。# の形のリンクをオンにしていますが、読者のページが見つかりません" : ""}`);
  });
}
