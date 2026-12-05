/**
 * 会員サイト連携（greed-learning）の管理画面。
 * 連携コードの発行・状態の確認・解除と、使い方の案内。
 */
import type { Hono } from "hono";
import type { AppContext } from "../context.js";
import { issuePairingCode, linkSummary, unlink } from "../services/member-link.js";
import { audit } from "./auth.js";
import { back, flashFrom } from "./common.js";
import { icon } from "./icons.js";
import { adminPage, h, jst, pageHeader } from "./ui.js";

const PATH = "/admin/member-link";

export function registerMemberLink(app: Hono, getCtx: () => Promise<AppContext>): void {
  app.get("/member-link", async (c) => {
    const ctx = await getCtx();
    const { row, issued, pending } = await linkSummary(ctx);
    const linked = Boolean(row?.linked_at && row.site_url);

    const status = linked
      ? `<section class="card"><h2 style="margin-top:0">連携中 <span class="pill good">有効</span></h2>
<table><tr><th>会員サイト</th><td>${h(row!.site_url)}</td></tr>
<tr><th>連携した日時</th><td>${h(jst(row!.linked_at))}</td></tr>
<tr><th>パスコードを渡した読者</th><td>${issued} 人</td></tr>
<tr><th>最後に送った日時</th><td>${row!.last_sync_at ? h(jst(row!.last_sync_at)) : '<span class="muted">まだ送っていません</span>'}${pending ? `（送信待ち ${pending} 人）` : ""}</td></tr>
${row!.last_error ? `<tr><th>直近のエラー</th><td><span class="pill bad">${h(row!.last_error)}</span>（次の回にもう一度送ります）</td></tr>` : ""}
</table>
<form method="post" action="${PATH}/unlink" class="actions" onsubmit="return confirm('連携を解除しますか？会員サイトへタグが送られなくなります。読者やパスコードの記録は消えません。')"><button type="submit" class="sub">${icon("power-off", 16)}連携を解除</button></form></section>`
      : `<section class="card"><h2 style="margin-top:0">未連携</h2><p class="muted">下で連携コードを発行し、会員サイトの管理画面「サイト設定 → tsuzuri-mail 連携」に貼り付けてください。連携できるのは、両方の管理画面に入れる人だけです。</p></section>`;

    const pairing = `<section class="card"><h2 style="margin-top:0">連携コード</h2>
<p class="muted">発行してから 30 分だけ、1 回だけ使えます。もう一度発行すると、前のコードは使えなくなります。${linked ? "連携し直すと、会員サイトへ全員のタグを送り直します。" : ""}</p>
<form method="post" action="${PATH}/pairing" class="actions"><button type="submit">${icon("key-round", 16)}連携コードを発行</button></form></section>`;

    const guide = `<section class="card"><h2 style="margin-top:0">使い方</h2>
<ol>
<li>フォームを「ダブルオプトイン」にし、「確認メールを送った直後に移動するページ」に会員サイトの <code>${linked ? h(row!.site_url) : "https://会員サイト"}/join</code> を入れます（仮登録完了の案内と、アカウント登録・ログインへのボタンが出ます）。</li>
<li>フォームのシナリオの 1 通目などに <code>%会員サイト%</code> と <code>%会員パスコード%</code> を書きます。パスコードは読者ごとに違い、会員サイトで 1 回だけ使えます。</li>
<li>自動化で「シナリオを最後まで受け取ったとき → タグを付ける」などを作ります。</li>
<li>会員サイトの「サイト設定 → tsuzuri-mail 連携」で、タグとプランを対応づけます。タグが付いている間だけ、そのプランの講座が開きます。タグが外れると閉じます（会員のアカウントや学習記録は消えません）。</li>
</ol>
<p class="muted">会員サイトへ送るのは、読者の id・タグ名・登録したフォームの名前だけです。メールアドレスは送りません。</p></section>`;

    const body = `${pageHeader({ title: "会員サイト連携", desc: "会員サイト（greed-learning）とつなぎ、タグで講座を開けるようにします。" })}${status}${pairing}${guide}`;
    return c.html(adminPage({ title: "会員サイト連携", active: PATH, body, flash: flashFrom(c) }));
  });

  app.post("/member-link/pairing", async (c) => {
    const ctx = await getCtx();
    const { code, expiresAt } = await issuePairingCode(ctx);
    await audit(ctx.db, "member-link.pairing-code");
    const body = `${pageHeader({ title: "連携コード", back: [PATH, "会員サイト連携"] })}
<section class="card"><p>このコードを、会員サイトの管理画面「サイト設定 → tsuzuri-mail 連携」に貼り付けてください。<b>${h(jst(expiresAt))}</b> まで、1 回だけ使えます。この画面を閉じると、もう表示できません。</p>
<textarea readonly rows="3" style="width:100%;font-family:var(--font-mono)" onclick="this.select()">${h(code)}</textarea></section>`;
    return c.html(adminPage({ title: "連携コード", active: PATH, body }));
  });

  app.post("/member-link/unlink", async (c) => {
    const ctx = await getCtx();
    await unlink(ctx);
    await audit(ctx.db, "member-link.unlink");
    return back(c, PATH, "ok", "連携を解除しました。会員サイト側の連携も解除してください");
  });
}
