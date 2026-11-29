# Cloudflare Workers で動かす（本番の標準構成）

tsuzuri-mail の本番は **Cloudflare Workers ＋ Supabase（PostgreSQL）＋ Amazon SES** で動かす。
VPS 版（`docs/vps.md`）と Lambda 版（`docs/aws-runbook.md`）は旧構成として残している（VPS からの移行元）。
VPS からの移行の順番は [migration-workers.md](migration-workers.md)。

```
読者のブラウザ ──HTTPS──▶ Worker「tsuzuri」（*.workers.dev）
                            ├─ 読者向けのページ（登録・確認・配信停止・配信設定・特典・計測・Web 版・特商法の表記）
                            ├─ 読者向けの API /api/…（段階 2：別のサイトに置いた静的なページから呼ぶ）
                            ├─ 決済の通知 /hooks/stripe
                            ├─ 管理画面 ADMIN_PATH（推測されにくいパス。Cloudflare Access をこのパスだけにかける）
                            ├─ Cron 毎分：自動化 → シナリオ・一斉配信を送信待ちに → SES のイベント → 送信
                            └─ Cron 毎日 18:00 UTC（日本時間 3:00）：スコア・バックアップ・古いデータの削除
       ──Hyperdrive──▶ Supabase の PostgreSQL（読者データの正本）
       ──R2──▶ tsuzuri-files（特典・商品のファイル）／ tsuzuri-backups（毎晩のバックアップ。暗号化）
       ──HTTPS（SigV4）──▶ Amazon SES（送信）／ SQS（バウンス・苦情。SNS → SQS は今のまま）
```

- 入り口は `packages/server/src/workers/index.ts`、設定は `deploy/cloudflare/wrangler.jsonc`。
- メールの送信は `MailProvider`（`providers/aws-http.ts` の `SesHttpProvider`）越しだけ。AWS SDK は Worker に載せない。
- 二重送信の防止は、今までどおり DB の一意制約（`messages.idempotency_key` と、送信前の `queued → sending` の更新）。

## 費用の目安（2026-11 時点）

| 項目 | 月額 | 備考 |
|---|---|---|
| Cloudflare Workers Paid | 5 ドル | アカウントごと。Workers・Hyperdrive・Cron を含む |
| R2 | 0 円の見込み | 無料枠は Standard で 10GB・Class A 100 万回・Class B 1,000 万回／月。バックアップの量は下の「容量」 |
| Supabase | Free 0 円／Pro 25 ドル | Free は 1 週間ほど使われないと一時停止・自動バックアップなし・500MB まで（バックアップは R2 で取る） |
| Amazon SES | 1,000 通あたり 0.10 ドル | 送った分だけ |
| Stripe（使うとき） | 月額 0 円 | 国内カードは決済ごとに 3.6% |

Workers の Free プランでは足りない：1 回の処理の CPU 時間が 10 ミリ秒までで、管理画面のパスワード照合（scrypt）だけで約 100 ミリ秒かかる（手元の workerd で測定）。毎分の送信も 10 ミリ秒には収まらない。

## 準備するもの

- Cloudflare のアカウント（ほかのツールとは別のアカウント）と Workers Paid
- Supabase のプロジェクト（今の DB）と、その接続文字列（下の 1）
- AWS：今の SES の ID・設定セット・SNS → SQS はそのまま使う。Workers 用の IAM ユーザーを足す（下の 4）
- 手元：Node.js 22 と pnpm。`pnpm install` 済み

## 構築の手順

### 1. DB の構造を最新にする（手元から）

```bash
DATABASE_URL='<Supabase の接続文字列>' pnpm tsuzuri migrate
```

- Worker はマイグレーションを実行しない（ファイルを読めないため）。版を上げたら、デプロイの前に手元で `migrate` する。
- `0020_security.sql` は、Supabase のデータ API（PostgREST）のロール（`anon`・`authenticated`）から表の権限を取り上げ、全部の表で RLS（行単位のセキュリティ）を有効にする。tsuzuri はデータ API を使わないので、これで読者のデータがデータ API から読めなくなる。`pnpm tsuzuri doctor` の「DB の公開設定」で確かめられる。
- **Hyperdrive には、マイグレーションを流したのと同じロール（表の持ち主）でつなぐ。** RLS は表の持ち主には効かないが、ほかのロールでつなぐと、ポリシーが無いので 1 行も読めなくなる。
- 接続文字列は、Cloudflare の手順どおりまず「Direct」を使う。Supabase の Direct は IPv6 だけのことがあり、Hyperdrive からつながらないときは「Session pooler」（ポート 5432）の文字列で作り直す（どちらでつながるかは未確認。作るときに Cloudflare が接続を試す）。

### 2. Hyperdrive と R2 を作る

```bash
pnpm wrangler login
```

```bash
pnpm wrangler hyperdrive create tsuzuri-db --connection-string='<Supabase の接続文字列>'
```

表示された id を `deploy/cloudflare/wrangler.jsonc` の `REPLACE_WITH_HYPERDRIVE_ID` に入れる。

```bash
pnpm wrangler r2 bucket create tsuzuri-files
```

```bash
pnpm wrangler r2 bucket create tsuzuri-backups
```

### 3. 設定（vars）を直す

`deploy/cloudflare/wrangler.jsonc` の `vars`：

| 名前 | 中身 |
|---|---|
| `PUBLIC_BASE_URL` | この Worker の workers.dev の URL（初回のデプロイで表示される）。フォームの送信先・List-Unsubscribe・パスキーの RP ID・Webhook の URL になる |
| `LINK_BASE_URL` | メール本文のリンクの基点（任意）。空なら `PUBLIC_BASE_URL` |
| `LINK_TOKEN_IN_FRAGMENT` | 段階 2 で `true`：確認・配信停止・配信設定のリンクを `/u/#<token>` の形にする |
| `CORS_ORIGINS` | 段階 2：静的なページを置いたサイトのオリジン（例 `https://ml.example.com`） |
| `SES_EVENTS_QUEUE_URL` | CDK の出力 `SesEventsQueueUrl` |
| `MAX_SEND_RATE` | SES の送信レート（通/秒）以下 |
| `ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` | Cloudflare Access の設定（下の 6）。入れると Worker 側でも Access の JWT を確かめる |
| `ADMIN_PASSWORD_LOGIN` | `off` でパスワード＋認証アプリのログインを止める（パスキーだけ） |

### 4. AWS：Workers 用の IAM ユーザー

`infra/tsuzuri.local.json` に `"tsuzuri:workersUser": "true"` を足して、**差分を確かめてから**デプロイする（オーナーの承認を得てから）。

```bash
cd infra && npx cdk diff
```

VPS 用ユーザー（`tsuzuri-vps`）の権限は変わらず、`tsuzuri-workers` が増えるだけになっていることを確かめる。権限は VPS 用と同じ（自分の送信ドメインからの SES 送信、SES のイベントのキューの受信・削除、SES の状態の読み取り）。Workers の送信元の IP は決まっていないので、IP では絞らない。アクセスキーは `aws iam create-access-key --user-name tsuzuri-workers` で作り、下の secret に入れる。移行が終わったら `tsuzuri:vpsUser` を `false` にして VPS 用を消す。

### 5. 秘密値（secret）を入れる

ファイルに書かない。1 つずつ入れる。

| 名前 | 中身 |
|---|---|
| `TOKEN_SECRET` | **VPS と同じ値**（送ったメールの配信停止リンクを使い続けるため） |
| `AWS_ACCESS_KEY_ID`・`AWS_SECRET_ACCESS_KEY` | `tsuzuri-workers` のアクセスキー |
| `BACKUP_ENCRYPTION_KEY` | `pnpm tsuzuri backup:key` で作る。パスワード管理アプリにも保管する（失うと復元できない） |
| `ADMIN_PASSWORD_HASH`・`ADMIN_TOTP_SECRET` | `pnpm tsuzuri admin:setup --local` で作ったもの（VPS と同じでよい） |
| `STRIPE_WEBHOOK_SECRET` | Stripe の Webhook の署名シークレット（販売を始めるとき） |

```bash
pnpm wrangler secret put TOKEN_SECRET -c deploy/cloudflare/wrangler.jsonc
```

### 6. 管理画面のパス・デプロイ・Cloudflare Access

管理画面のパスを、推測されにくいものにする（既定の `/admin` は使わない）。

```bash
pnpm tsuzuri admin:path
```

`/tsuzuri-platen-R7k2mQ9xLpWd` のような「つづりらしい言葉＋英数字 12 文字」が出るので、`vars.ADMIN_PATH` に入れてデプロイする。管理画面はこの URL をブックマークして開く（パスはメールにもログにも出さない）。

```bash
pnpm cf:deploy
```

Cloudflare Access（Zero Trust）で self-hosted のアプリケーションを作り、`<Worker の workers.dev のホスト><ADMIN_PATH>` を守る（自分だけが入れるポリシー）。**Worker 全体にはかけない**（登録フォーム・配信停止・Webhook が止まる）。

- アプリケーションの AUD タグとチームのドメインを `ACCESS_AUD`・`ACCESS_TEAM_DOMAIN` に入れて、もう一度デプロイする。Worker が管理画面へのリクエストで Access の JWT を確かめるので、Access の設定の漏れや、パスの書き方の違い（`%` を使った書き方など）があっても、管理画面には入れない。
- 守りの本体は Access とログイン（パスキー）。パスを隠すのは、攻撃の的になりにくくするための補助。
- 管理画面が読み込むもの（htmx・アイコン・パスキーの API）は、すべて管理画面のパスの下にある。
- パスキーは workers.dev のホスト名に結びつく。VPS で登録したものは使えないので、移行のときに 1 回登録し直す（古いものは「パスキー」の画面で消す）。パスを変えても、ホスト名が同じならパスキーはそのまま使える。
- パスキーを登録したら `ADMIN_PASSWORD_LOGIN` を `off` にすると、パスワード＋認証アプリのログインを止められる。パスキーが 1 つも無い間は、締め出さないよう `off` でも受け付ける。

### 7. 確かめる

```bash
curl -s https://<Worker のホスト>/health
```

管理画面で「設定」「送信ドメイン」「バックアップ」を開き、手元で `pnpm tsuzuri doctor` を実行する（`DATABASE_URL` は Supabase、`PUBLIC_BASE_URL` は Worker の URL）。

### 管理画面を別の Worker にする（代わりの案）

Access をパスだけにかけられないときは、同じコードを `SURFACES` で 2 つの Worker に分けられる。

- 読者向け：`SURFACES = "public"`（Cron もこちら）
- 管理画面：`SURFACES = "admin"`、名前を変え（例 `tsuzuri-admin`）、Cron は無し。`PUBLIC_BASE_URL` は読者向けの URL のまま、`ADMIN_BASE_URL` に管理画面の URL（パスキーはこのホストに結びつく）。Access は管理画面の Worker 全体にかける。

wrangler.jsonc の `env` に 2 つ目を足して `wrangler deploy --env <名前>` で載せる。

## 本文のリンクのサイト（段階 1・段階 2）

メール本文のリンクを、自分のドメインのサブドメイン（例 `mail.example.com`）にできる。**設定は管理画面の「公開ページとドメイン」で行う**（環境変数の `LINK_BASE_URL`・`LINK_TOKEN_IN_FRAGMENT`・`CORS_ORIGINS` より優先する。ほかの人に渡すときも、画面だけで設定できる）。

1. サーバーを選ぶ（静的なファイルが置ければよい）。置くファイルは、管理画面の「公開ページとドメイン」から、種類ごとに zip でダウンロードできる。

   | 置き場所 | 転送の設定のファイル | 例 |
   |---|---|---|
   | Apache 互換 | `.htaccess` | Xserver・ロリポップ・さくらのレンタルサーバーなど |
   | nginx | `tsuzuri-nginx.conf`（server ブロックに入れる） | VPS |
   | Netlify・Cloudflare Pages | `_redirects`・`_headers` | |
   | Vercel | `vercel.json` | |

   - 段階 1：転送だけ（すべてのリンクを、同じパスのままアプリへ）。
   - 段階 2：確認・配信停止・配信設定のページ（`confirm/`・`u/`・`p/`）＋転送。ページは URL の `#` の後ろからトークンを読み、本文（JSON）で API に送る。`#` の後ろはサーバーに送られないので、置いた先のアクセスログにも Referer にも残らない。外部のスクリプト・フォントは読み込まず、インラインのスクリプトは CSP のハッシュで許可する。
   - POST（フォームの送信・古いメールのワンクリック配信停止）は 307 で転送する（メソッドが変わらないように）。Netlify・Cloudflare Pages・Vercel はメソッドで分けられないので、転送はすべて 307 にしている。
   - 手元で作るなら `pnpm tsuzuri site:build --stage 1|2 --target apache|nginx|netlify|vercel --api https://<Worker のホスト> --out <dir>`。
2. DNS（どの DNS サービスでも同じ）：
   - 本文のリンクに使うサブドメインを、ファイルを置いたサーバーに向ける（サーバーの案内どおり A／AAAA か CNAME）。
   - そのサブドメインに MX・TXT など別のレコードがあるときは、CNAME を置けない（DNS の決まり）。A／AAAA を使う。
   - 送信ドメインの DKIM（`…._domainkey` の CNAME）・MAIL FROM（`bounce` の MX と TXT）・DMARC（`_dmarc` の TXT）には触れない。
   - サーバーで https（無料の証明書など）を有効にする。
3. 管理画面の「公開ページとドメイン」で本文のリンクの URL を入れ、「置いたファイルを確かめる」を押す。段階 2 のページを置いたら、「`/u/#…` の形にする」をオンにする。本文のリンクのサイトのオリジンは、自動で CORS に入る。
4. ワンクリック配信停止のヘッダー（List-Unsubscribe）とフォームの送信先は、設定にかかわらずアプリ（workers.dev）に直接向く。

GitHub Pages のように転送の設定ができない置き場所では、段階 1・2 とも使えない（古いメールのリンクが動かないため）。

## 毎分・毎晩の処理

- 毎分：自動化 → シナリオ・一斉配信を送信待ちに → SES のイベント（最大 100 件）→ 送信。送信は `SEND_WINDOW_SECONDS`（既定 45 秒）の間、`MAX_SEND_RATE` を超えない速さで送り、残りは次の回に回す。1 時間に送れるのは多くても `MAX_SEND_RATE × 45 ÷ 1.1 × 60` 通ほど（`MAX_SEND_RATE` が 1 なら約 2,400 通。送信の間隔に 1 割の余裕を取っているため）。
- 確認メールと、登録完了の直後のシナリオの 1 通目は、応答のあと（`waitUntil`）にすぐ送る。
- Cron どうしが重なっても、送信の前に `queued → sending` を DB で更新できたものだけを送るので、二重には送らない。

## バックアップ（Supabase → R2）

- 毎晩 3 時（日本時間）に、全部の表（送信記録・行動履歴を含む）を表ごと 5,000 行ずつに分け、`BACKUP_ENCRYPTION_KEY` で暗号化して `tsuzuri-backups` に置く（`backups/<日付>/…`）。最後に `manifest.tzx` を書いたら完了。保存期間（`BACKUP_KEEP_DAYS`、既定 30 日）を過ぎた日は消す。
- 1 つの読み取り専用トランザクションの中で読むので、表どうしの中身はそろう。Workers のメモリ（128MB）に収まるよう、全部を 1 つにまとめない。
- 管理画面の「バックアップ」で、保存している量・30 日分の見込み・R2 の無料枠に対する割合を見られる。今すぐ取ることもできる。

### 容量の目安（手元で測定）

| データ | 1 日分の大きさ |
|---|---|
| 読者 5,000 人・送信記録 12 万件・行動履歴 30 万件 | 約 5.7MB（30 日分で約 172MB） |

R2 の無料枠（10GB）の 2% 未満。読者が 10 倍になっても無料枠に収まる見込み。

### 復元

1. 管理画面の「バックアップ」で日付を選んでダウンロードする（暗号化したまま 1 つのファイル `.tzb`）。
2. 手元で、復元先の DB と鍵を環境変数で渡して読み込む（鍵はコマンドの引数に書かない）。

```bash
DATABASE_URL='<復元先>' BACKUP_ENCRYPTION_KEY='<TZK1-…>' TOKEN_SECRET='<元と同じ値>' pnpm tsuzuri backup:restore tsuzuri-backup-2026-11-28.tzb --yes
```

`--yes` を付けないと、中身を確かめて表示するだけで何も変えない。読者 5,000 人ぶりのデータ（43 万行）で約 18 秒だった。

## 手元で動かす（wrangler dev）

```bash
pnpm cf:dev
```

- DB は `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` で手元の PostgreSQL を指す。R2 は手元に作られる。
- 秘密値は `deploy/cloudflare/.dev.vars`（コミットしない）に書く。**`$` は `\$` と書く**（`.dev.vars` では `$` が変数として展開され、`ADMIN_PASSWORD_HASH` が壊れる。`wrangler secret put` では起きない）。
- `MAIL_PROVIDER = "console"` にすると、送らずにログに出す。
- Cron は `curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"`（毎晩の分は `cron=0+18+*+*+*`）。

## オーナーが確かめること（コードからは分からない）

一覧は [migration-workers.md](migration-workers.md) の「オーナーが確かめること」。
