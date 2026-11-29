# VPS から Cloudflare Workers への移行：事前チェック・計画・注意点

方針（オーナー決定、2026-11-28 改訂）の要点：

- Workers は `*.workers.dev` で動かす（独自ドメインは付けない）。サイトのドメインの DNS は今のレンタルサーバー（Xserver）のまま。
- 送信ドメインのサブドメイン（以下「ml サブドメイン」）は、VPS から Xserver に戻す。段階 1 は `.htaccess` で workers.dev へ転送するだけ、段階 2 は読者のページを静的な HTML として置き、Workers の API を呼ぶ。
- 管理画面は workers.dev の上に置き、管理画面のパス（`ADMIN_PATH`。`pnpm tsuzuri admin:path` で作る推測されにくいパス）だけに Cloudflare Access をかける。
- 本文のリンクの URL・`#` の形のリンク・CORS は、管理画面の「公開ページとドメイン」で設定する（Xserver 以外の置き場所・DNS でも動くように、置くファイルは種類ごとに作れる）。
- SES の ID と、AWS 側の SNS → SQS は変えない。

この文書の中で、コードで確かめたことには場所（ファイル:行）を付けた。推測には「未確認」と付けた。

---

## 1. 公開している URL の一覧

`packages/server/src/http/app.ts`・`http/api.ts`。読者向けのルートは、どれも Cookie・セッションを使わない（本人の確認は URL か本文の署名付きトークン）。

| メソッド | パス | 返すもの | 行 | 備考 |
|---|---|---|---|---|
| GET | `/health` | テキスト | app.ts:149 | |
| GET | `/files/:token` | ファイル | app.ts:163 | 署名付き・10 分で期限切れ。Workers では R2 から |
| GET | `/f/:slug` | HTML | app.ts:200 | フォーム |
| GET | `/f/:slug/embed` | テキスト | app.ts:209 | 貼り付け用のタグ |
| POST | `/f/:slug` | HTML（303）／JSON（`Accept: application/json`） | app.ts:216 | 登録 |
| GET | `/f/:slug/done`・`/f/:slug/sent`・`/sent` | HTML | app.ts:279・285・297 | |
| GET | `/confirm/:token` | HTML／303 | app.ts:301 | **GET で登録を確定する** |
| GET | `/legal`・`/legal/commerce` | HTML | app.ts:312・331 | 送信者情報・特商法の表記 |
| POST | `/hooks/:provider` | JSON | app.ts:346 | Stripe の Webhook（署名を確かめる） |
| GET・POST | `/u/:token` | HTML | app.ts:365・375 | 配信停止。POST はワンクリック配信停止（RFC 8058）も |
| GET・POST | `/p/:token` | HTML／303 | app.ts:384・431 | 配信設定 |
| GET・HEAD | `/c/:token` | 302 | app.ts:451・452 | クリックの計測 |
| GET | `/o/:file` | GIF | app.ts:454 | 開封の計測 |
| GET | `/d/:token` | 302 | app.ts:460 | 特典・商品のファイル |
| POST | `/r/:token` | 204 | app.ts:467 | Web 版の読了 |
| GET | `/w/:id` | HTML | app.ts:474 | Web 版 |
| POST | `/api/confirm`・`/api/unsubscribe`・`/api/preferences/get`・`/api/preferences` | JSON | api.ts:23・32・41・55 | 段階 2 の API（トークンは本文） |
| GET | `/api/forms/:slug` | JSON | api.ts:67 | 段階 2：フォームの定義 |
| 全部 | `ADMIN_PATH`（既定 `/admin`）とその下 | HTML・JS | app.ts の `app.route(A(), …)` | 管理画面。Cookie `tz_admin`（Path=管理画面のパス、HttpOnly、SameSite=Strict） |

SES の HTTP の入り口は無い。バウンス・苦情は SQS を取りに行く（Workers では毎分の Cron。`workers/worker.ts` の `pollSesEvents`）。

## 2. 段階 1 の転送で壊れるもの

段階 1 の `.htaccess`（`site:build --stage 1 --target apache`）は、POST を 307、それ以外を 302 で、同じパス・同じ query のまま workers.dev へ送る（`src/xserver/build.ts` の `stage1Htaccess`）。

- **GET のリンク**（`/c` `/o` `/d` `/u` `/p` `/confirm` `/w` `/legal` `/f`）：302 で動く見込み。転送のあとのページは workers.dev から出るので、`/u` `/p` のページの中の form（action なし）は workers.dev に送られる。開封の画像（`/o`）を、メールソフトの画像の中継が転送先までたどるかは未確認。
- **POST /u/:token**（古いメールのワンクリック配信停止）：301・302 ではブラウザやメールサービスがメソッドを GET に変えることがある。GET になると確認のページを返すだけで、**配信が止まらない**。そのため 307 にしている。メールサービスが 307 をたどるかは未確認（オーナーが確かめる）。
- **POST /f/:slug**（ほかのページにすでに貼ってあるフォームタグ）：タグの送り先は古い URL（app.ts:209 で作るタグの action）。307 でメソッドと本文は保たれる見込み。埋め込みを許すサイト（`allowed_origins`）を設定しているフォームでは、サイトをまたぐ転送のあと Origin が `null` になり、Referer で確かめることになる（app.ts:223-229。Fetch の仕様からの推測で未確認）。
- **301 は使わない**：ブラウザが覚えてしまい、段階 2 で ml サブドメインにページを置いても戻ってこない。
- **今のメールの本文のリンクは workers.dev になる**：方針どおり段階 1 で `PUBLIC_BASE_URL` を workers.dev にすると、新しく送るメールの本文のリンクがすべて `*.workers.dev` になる。迷惑メールの判定で不利になるおそれがある（未確認）。転送で GET が動くと確かめられたら、段階 1 のうちに `LINK_BASE_URL` を ml サブドメインにすると、本文のリンクは ml サブドメインのまま（転送を 1 回はさむ）、ワンクリック配信停止のヘッダーとフォームの送信先は workers.dev に直接向く（sending.ts:209-266）。
- **HSTS**：今の VPS は `Strict-Transport-Security` を返している（app.ts:121。includeSubDomains なし）。一度来たブラウザは、ml サブドメインに HTTPS でしかつながらない。DNS を Xserver に切り替えてから Xserver の証明書ができるまでの間、そのブラウザでは警告を越えてつなぐこともできない。

## 3. PUBLIC_BASE_URL の使われ方

| 使い道 | 場所 | 使う URL |
|---|---|---|
| 本文のリンク（配信停止・配信設定・確認） | services/sending.ts:209・211・226（`readerPageUrl`） | `LINK_BASE_URL`（無ければ `PUBLIC_BASE_URL`）。段階 2 は `/u/#<token>` の形にできる |
| 本文のリンク（Web 版・特典・クリック・開封） | services/sending.ts:224-240 | `LINK_BASE_URL` |
| ワンクリック配信停止のヘッダー | services/sending.ts:266 | **常に `PUBLIC_BASE_URL`**（POST を転送させない） |
| フォームの送信先・貼り付け用のタグ | http/app.ts（フォームのページ）、admin/content.ts（タグ） | `PUBLIC_BASE_URL` |
| 埋め込みのオリジンの確認 | http/app.ts:225 | `PUBLIC_BASE_URL` と `LINK_BASE_URL` のオリジンを自分のものとして扱う |
| パスキーの RP ID と origin | admin/passkeys.ts:46-47 | `ADMIN_BASE_URL`（無ければ `PUBLIC_BASE_URL`）のホスト |
| 管理画面の CSRF の確認 | admin/auth.ts:85 | リクエストのオリジン・`PUBLIC_BASE_URL`・`ADMIN_BASE_URL` |
| Cookie | admin/auth.ts:57 | ホストだけ（Domain を付けない）。URL の設定には依存しない |
| doctor | services/doctor.ts:54・191・193 | `PUBLIC_BASE_URL` が https か、`/health` と `/legal` に届くか |

「リンクに使う URL」と「アプリ自身の URL」は、**分けて設定できるようにした**（`LINK_BASE_URL`・`LINK_TOKEN_IN_FRAGMENT`。context.ts の `linkUrl`・`readerPageUrl`）。workers.dev に変えたときの影響：パスキーは登録し直し（ホスト名が変わるため）。それ以外は設定だけで済む。

## 4. 別のサイトに置いたフォームからの送信

- **HTML のフォーム**（`<form method="post">`、ページが移る）：CORS は要らない。`allowed_origins` が空のフォームはオリジンを確かめない（app.ts:223）。設定しているなら、フォームを置くサイトのオリジンを足す。
- **fetch で送る**（ページが移らない）：`CORS_ORIGINS` に、そのサイトのオリジンを入れる（app.ts の CORS。credentials なし＝Cookie を送らせない）。`/f/*` と `/api/*` に効く。
- **レート制限**：Workers では Rate Limiting バインディングで、`CF-Connecting-IP`（読者の IP。Cloudflare が付けるので読者は偽れない）ごとに数える（http/ratelimit.ts、workers/worker.ts の `limiterFor`）。ブラウザが直接 Workers に送るので、読者ごとに数えられる。**サーバーどうしで中継すると（PHP など）、全員が中継元の IP になり、登録の上限（1 分 10 件）に全体で引っかかる**ので、中継はしない。

## 5. 段階 2 で分けるページ（実装済み）

管理画面の「公開ページとドメイン」から zip でダウンロード、または `pnpm tsuzuri site:build --stage 2 --target apache|nginx|netlify|vercel --api <Worker の URL> --out <dir>`（src/site/build.ts）。

| ページ | 静的な HTML ＋ API |
|---|---|
| 確認 `/confirm/#<token>` | 開くと `/api/confirm` を呼ぶ。GET のリンクを開くだけでは確定しない（スクリプトを動かさない、リンクの確認の仕組みでは確定しない） |
| 配信停止 `/u/#<token>` | ボタンで `/api/unsubscribe` |
| 配信設定 `/p/#<token>` | `/api/preferences/get` で読み、`/api/preferences` で保存 |
| フォーム | 貼り付け用のタグ（送り先は Workers）をそのまま置く。または `/api/forms/:slug` から組み立てる |
| 計測・特典・Web 版・ファイル・特商法の表記・送信者情報 | ページにはしない。`.htaccess` で Workers へ 302 |

トークンの置き場所：**fragment（`#` の後ろ）を勧める**（実装もこちら）。

- fragment はサーバーに送られないので、Xserver のアクセスログにも、Referer にも残らない。ページは読んだらすぐアドレス欄から消し、API には本文（JSON）で送る（URL に載せない）。
- 配信停止・配信設定のトークンには期限が無い（core/src/security/tokens.ts:20）。漏れると、他人がその読者の配信を止めたり設定を変えたりできるので、ログに残さないことが大事。
- 弱点：スクリプトが動かないと使えない。古いメールのリンク（パスにトークン）は、`.htaccess` が `/u/#<token>` に移す。この最初の 1 回だけは、Xserver のログにトークンが残る。

## 6. Cloudflare Access との組み合わせ

- 管理画面のパスは `ADMIN_PATH` で変えられる（admin/paths.ts。既定は `/admin`）。`pnpm tsuzuri admin:path` で「つづりらしい言葉＋英数字 12 文字」のパスを作り、そこに Access をかける。パスを隠すのは補助で、守りの本体は Access とログイン。
- 管理画面が読み込むものは、すべて管理画面のパスの下にある：htmx は `<ADMIN_PATH>/assets/htmx.min.js`、アイコンはインラインの SVG、パスキーの API は `<ADMIN_PATH>/passkey*`。その外に、ログインが必要な画面は無い（test/admin-path.test.ts が、パスを変えた状態で全画面をたどって確かめる）。
- **パスの書き方の違い**：Hono は `/%61dmin/x` を `/admin/x` として処理する（手元で確認）。Access が同じように解釈するかは未確認。そのため Worker 側でも、管理画面へのリクエストで Access の JWT を確かめる（http/access.ts、app.ts:142-144。`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` を入れたとき）。JWT が無ければ、Access の設定の漏れがあっても 403 になる。
- Cloudflare の文書には、self-hosted のアプリケーションでホスト名とパス（例 `<Worker>.workers.dev` の一部のパス）を守れるとある。実際にかかるかはオーナーが確かめる。かからなければ、管理画面を別の Worker に分けて Worker 全体にかける（docs/cloudflare.md の「管理画面を別の Worker にする」。コードは対応済み）。

## 7. 依頼 10 との関係

依頼 10（Workers 版の入り口）は実装済み（packages/server/src/workers/）。今回の方針に合わせて、次を足した。

- 足したもの：`LINK_BASE_URL`・`LINK_TOKEN_IN_FRAGMENT`、読者向けの API と CORS、Xserver に置くファイルを作る CLI（段階 1・2）、Access の JWT の確認、Rate Limiting、Supabase のデータ API からの切り離し（0020_security.sql）、パスキーをロックの対象から外す、R2 への暗号化バックアップ。
- 要らなくなったもの：独自ドメイン・ルートの設定、Caddy、`ADMIN_PATH`。

---

## 移行の計画

### 段階 0：準備（VPS はそのまま動かす）

1. Cloudflare の新しいアカウントで Workers Paid。Hyperdrive・R2 を作る（docs/cloudflare.md の 1〜3）。
2. **本番とは別の Supabase のプロジェクト**（検証用）に `pnpm tsuzuri migrate`。そこに向けた Hyperdrive で Worker をデプロイし、`MAIL_PROVIDER=console` で、登録・確認・配信停止・管理画面・毎分の処理・バックアップと復元を確かめる。
3. Workers 用の IAM ユーザー：`cdk diff` を見せてオーナーの承認をもらってから `cdk deploy`（docs/cloudflare.md の 4）。
4. 管理画面のパス：`pnpm tsuzuri admin:path` で作り `ADMIN_PATH` に入れる。Access：そのパスのアプリケーションを作り、`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` を入れる。Access 無しで開くと 403、Access を通ると開けることを確かめる。

### 段階 1：移す（コードの変更なし。設定だけ）

1. 本番の Supabase に `pnpm tsuzuri migrate`（0019 販売・0020 セキュリティが入る。VPS の動きは変わらない）。
2. データ：**今の VPS がすでに Supabase を使っているので、Worker も同じ Supabase につなげば、データの引き継ぎは要らない**（DB はそのまま）。別の DB に移すときだけ、VPS の管理画面の「データの引き継ぎ」で書き出し、Workers の管理画面で読み込む。どちらでも TOKEN_SECRET は VPS と同じ値にする。
   - 0019・0020 は、古い版の VPS が動いたままでも問題ない（足すだけで、今の動きを変えない）。ただし VPS も Worker と同じロール（表の持ち主）でつないでいること（RLS のため）。
3. **VPS の送信を止めてから** Worker の Cron を動かす（両方が同時に送ると、一意制約で二重送信は防げるが、送信レートが合わさって SES の上限を超えうる）。
4. Xserver で ml サブドメインを作り、段階 1 の zip（管理画面の「公開ページとドメイン」） の `.htaccess` を置く。Xserver の無料 SSL を有効にする。
5. DNS の ml サブドメインの向き先（A レコード）を、VPS から Xserver に変える。SES の DKIM・`bounce` のレコードには触れない。
6. 確かめる：古いメールのリンク（クリック・配信停止のページ・確認）、ワンクリック配信停止（POST）、貼ってあるフォームからの登録。
7. 数日見て問題がなければ、VPS・NPM・`tsuzuri-vps` の IAM ユーザーを片づける（`tsuzuri:vpsUser` を `false` → `cdk diff` → 承認 → `cdk deploy`）。

### 段階 2：読者のページを Xserver に置く（段階 1 が落ち着いてから）

1. 段階 2 の zip（管理画面の「公開ページとドメイン」） で作ったファイルを、ml サブドメインの公開フォルダに置く（段階 1 の `.htaccess` を置き換える）。
2. 管理画面の「公開ページとドメイン」で、本文のリンクの URL を ml サブドメインにし、「置いたファイルを確かめる」で段階 2 のページが見えたら、「`/u/#…` の形にする」をオンにする（CORS には自動で入る。デプロイは要らない）。
3. 確かめる：新しいメールの確認・配信停止・配信設定のリンクが ml サブドメインのページで動くこと、古いメールのリンクも動くこと、ワンクリック配信停止のヘッダーが workers.dev を向いていること。

---

## セキュリティの課題と注意点

| # | 課題 | 手当て | 状態 |
|---|---|---|---|
| 1 | Supabase のデータ API：SQL で public に作った表には、`anon`・`authenticated` に読み書きの権限が付くことがある。データ API の URL とキーを知る人に、読者の表を読まれうる | 0020_security.sql で権限を取り上げ、全部の表で RLS を有効にする。doctor の「DB の公開設定」で確かめる。使わないならデータ API を Supabase の設定で止めるとなおよい | 実装済み。本番の DB に `migrate` すると効く |
| 2 | RLS を有効にしたので、表の持ち主以外のロールで Hyperdrive からつなぐと 1 行も読めない | Hyperdrive は、マイグレーションを流したのと同じロールでつなぐ | 手順書に記載 |
| 3 | 新しい表を作ったときの RLS の付け忘れ | 新しい表を作るマイグレーションには `ENABLE ROW LEVEL SECURITY` を書く。doctor が知らせる | CLAUDE.md に記載 |
| 4 | 管理画面のロックを他人に起こされ、オーナーが入れなくなる | パスワードの失敗だけを数え、パスキーはロックの対象にしない（admin/auth.ts:21）。パスキーのログインも接続元ごとに 1 分 10 回まで | 実装済み |
| 5 | Access のパスの書き方の違いによるすり抜け | Worker 側で Access の JWT を確かめる | 実装済み（設定を入れたとき） |
| 6 | 配信停止・配信設定のトークンに期限が無い | ログ・Referer に残さない（fragment、`Referrer-Policy: no-referrer`）。漏れたときは TOKEN_SECRET を変えるしかない（すべてのリンクが無効になる） | 段階 2 で fragment に |
| 7 | GET の確認リンクを、メールのリンクの確認の仕組みが開いて登録が確定する | 段階 2 の確認ページは、スクリプトが動いたときだけ確定する | 段階 2 で解消 |
| 8 | 段階 1 で本文のリンクが `*.workers.dev` になる（迷惑メールの判定、未確認） | 段階 1 から `LINK_BASE_URL` を ml サブドメインにする（転送で GET が動くと確かめたあと） | 設定で選べる |
| 9 | 秘密値の置き場所 | Worker の secret だけ（`wrangler secret put`）。手元の `.dev.vars` はコミットしない（.gitignore 済み）。`.dev.vars` では `$` を `\$` と書く | 手順書に記載 |
| 10 | バックアップに読者のメールアドレスが入る | `BACKUP_ENCRYPTION_KEY` で暗号化してから R2 に置く。鍵が無いときは取らない。鍵はパスワード管理アプリにも保管 | 実装済み |
| 11 | Workers の送信元の IP が決まらないので、IAM ユーザーを IP で絞れない | 送信元ドメイン・設定セット・キューで絞る。キーが漏れたら IAM で無効にする | 実装済み（CDK） |
| 12 | Stripe の Webhook のなりすまし・送り直し | 署名を確かめ、5 分より古いものは断る。同じ通知は一意制約で 1 回だけ | 実装済み |
| 13 | プレビュー用の URL から管理画面が開ける | `preview_urls: false` | 設定済み |
| 14 | 管理画面だけ外部のフォント（Google Fonts）を読み込む（admin/ui.ts の ADMIN_CSP） | 読者向けのページは読み込まない（CLAUDE.md のとおり）。管理画面も止めたいなら書体を端末のものにする | そのまま |

## オーナーが確かめること（コードからは分からない）

1. Xserver の `.htaccess` の `R=307` で、POST（フォームの送信、ワンクリック配信停止）が workers.dev に届くか。主なメールサービスのワンクリック配信停止が 307 をたどるか。届かない場合、古いメールの配信停止は「ページを開いてボタンを押す」（GET のリンク）に頼ることになる。
2. ml サブドメインの向き先を Xserver に変えてから、無料 SSL が発行されるまでの時間。DNS を変える前に発行できるか。HSTS のため、その間は一度来た読者がつなげない。
3. Cloudflare Access の self-hosted のアプリケーションで、`<Worker>.workers.dev<ADMIN_PATH>` だけを守れるか。その下のパス（`…/login` など）も含まれるか。
4. Hyperdrive から Supabase の Direct の接続文字列でつながるか（IPv6）。だめなら Session pooler で作り直す。
5. Supabase の Free で、毎分の Cron があれば一時停止しないか。
6. Xserver の `.htaccess` で `mod_headers`（`Header always set`）が使えるか（使えなくてもページの中の meta で CSP と Referrer は効く）。
7. Stripe の Payment Link のメタデータ（`tsuzuri_product`）が、通知に引き継がれるか（販売を始めるとき。テストモードで）。

## 方針への指摘と代わりの案

- **段階 1 から `LINK_BASE_URL` を ml サブドメインにする**ことを勧める（課題 8）。転送で GET が動くことを確かめるだけで済み、段階 2 でリンクの形を変えるときの手間も減る。
- **POST の転送が届かなかったときの代わりの案**：VPS の Caddy を「workers.dev への中継（reverse_proxy）」だけにして数週間残す。中継ならメソッドも本文もそのまま届き、SSL の空白も起きない。ただし中継では接続元がすべて VPS の IP になり、レート制限の数え方が崩れる（Workers で `X-Forwarded-For` を信じる設定が別に要る。未実装）。そのため、中継は「古いメールのワンクリック配信停止が届かない」とわかったときだけの一時的な手段にする。
- **Access がパスだけにかからなかったとき**：管理画面を別の Worker に分ける（コードは `SURFACES` で対応済み）。
