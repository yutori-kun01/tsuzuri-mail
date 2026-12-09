# Cloudflare Workers + Supabase での運用

VPS を使わずに、Cloudflare Workers で動かす構成。DB は Supabase の PostgreSQL、メールは今までどおり Amazon SES を使う。
アプリの中身（公開ページ、管理画面、シナリオ、スコア）は VPS 版と同じで、入口だけが `packages/server/src/cloudflare/worker.ts` に変わる。

```
読者のブラウザ ──HTTPS──▶ Cloudflare Workers（tsuzuri-mail）
                            │  ├─ 公開ページ・管理画面（fetch）
                            │  ├─ 毎分（Cron）：シナリオ・一斉配信を送信待ちに
                            │  │               → SES のイベント ◀── SQS ◀── SNS ◀── SES（バウンス・苦情）
                            │  │               → 送信待ちを SES のレート以下で送る ──▶ Amazon SES ──▶ 読者のメール
                            │  └─ 毎日 3:00（Cron）：スコア・R2 へのバックアップ・古いデータの削除
                            ├──▶ Hyperdrive ──▶ Supabase（PostgreSQL）
                            └──▶ R2：特典ファイル（tsuzuri-files）、バックアップ（tsuzuri-backups）
```

## VPS 版との違い

| 項目 | VPS 版 | Cloudflare 版 |
| --- | --- | --- |
| 常駐プロセス | 1 つのプロセスがずっと動く | 無い。リクエストと Cron（毎分・毎日）のたびに起動する |
| 送信 | 送信ワーカーが常に送る | 毎分の Cron の中で、`SEND_BUDGET_SECONDS` 秒まで送る。1 分あたり最大でおよそ `MAX_SEND_RATE × SEND_BUDGET_SECONDS` 通 |
| 確認メール | すぐ送る | 応答を返したあとにすぐ送る（失敗しても次の毎分の処理で送る） |
| バウンス・苦情 | SQS を常に取りに行く | 毎分、送る前に取り込む（配信停止を送信より先に反映するため） |
| 特典ファイル・バックアップ | VPS のディスク | R2（バケットは公開しない。特典は署名付き・10 分で切れるリンクでだけ配る） |
| IP ごとの制限 | プロセス内のメモリ | Workers の Rate Limiting（回数は同じ） |
| HTTPS | Caddy など | Cloudflare（証明書は自動） |
| AWS の呼び出し | AWS SDK | `aws4fetch` で SES・SQS の API を直接呼ぶ（Workers では SDK が重いため） |

## 必要なもの

- **Cloudflare のアカウント**と **Workers Paid プラン**（月 5 ドル）。管理画面のログインで使う scrypt は CPU を使うので、無料プランの CPU 時間の上限（1 回 10ms）を超えるため。
- 公開 URL に使う**ドメインを Cloudflare に置く**（ネームサーバーを Cloudflare にする）。例：`mail.example.com`。
- **Supabase のプロジェクト**。リージョンは東京（Northeast Asia (Tokyo)）を選ぶ。本番は、自動バックアップがあり、使われないときに止まらない Pro プランをすすめる。
- **AWS（SES）**。VPS 版と同じ `TsuzuriVps` スタックを使う（SES の設定セット、SNS → SQS、IAM ユーザー）。SES の準備と本番申請は [ses-setup.md](ses-setup.md)。

## 初回の構築

コマンドはすべて手元のパソコンで、リポジトリの一番上のフォルダで実行する。

### 1. Supabase

1. Supabase でプロジェクトを作る。DB のパスワードはパスワードマネージャーに保存する。
2. 「Connect」から**Session pooler**（ポート 5432）の接続文字列をコピーする。Transaction pooler（6543）は使わない（Hyperdrive が接続をまとめるため）。
3. 「Database Settings」の「SSL Configuration」から CA 証明書（`prod-ca-2021.crt`）をダウンロードする。公開情報なので、置き場所はどこでもよい。
4. 手元の `.env`（コミットされない）に接続先を書き、DB の構造と content を流し込む。

```bash
# .env
DATABASE_URL=postgresql://postgres.xxxx:<パスワード>@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres
DATABASE_CA_FILE=./prod-ca-2021.crt
```

```bash
pnpm tsuzuri sync
```

5. このアプリは Supabase の Data API（REST）を使わない。`sync`（と `migrate`）は毎回、全表の RLS を有効にし、`anon`・`authenticated` の権限を外す。念のため、Supabase の「Project Settings → Data API」で Data API を切っておくとよい（切ってもアプリの動きは変わらない）。

`sync` は、マイグレーションを流したあとに `content/` のシナリオ・フォーム・置き換え文字を DB に入れる。content を直したときも、同じコマンドで反映する（Worker のデプロイは要らない）。

### 2. AWS

[vps.md](vps.md) の「1. AWS 側」のとおりに `TsuzuriVps` スタックをデプロイする。そのあとで次の 2 つを控える。

- 出力の `SesEventsQueueUrl`
- IAM ユーザー `tsuzuri-vps` のアクセスキー（vps.md の手順で作るもの）

### 3. Cloudflare にログインする

```bash
npx wrangler login
```

ブラウザが開くので、使う Cloudflare のアカウントで許可する。`npx wrangler whoami` で、どのアカウントでログインしているかを確かめられる。

### 4. R2 と Hyperdrive を作る

```bash
npx wrangler r2 bucket create tsuzuri-files
```

```bash
npx wrangler r2 bucket create tsuzuri-backups
```

Supabase の CA を Cloudflare に登録し、証明書を検証する設定で Hyperdrive を作る。

```bash
npx wrangler cert upload certificate-authority --ca-cert prod-ca-2021.crt --name supabase-ca
```

```bash
npx wrangler hyperdrive create tsuzuri-db --connection-string="<Session pooler の接続文字列>" --ca-certificate-id <上のコマンドで出た ID> --sslmode verify-full
```

出力された Hyperdrive の `id` を、`deploy/cloudflare/wrangler.jsonc` の `REPLACE_WITH_HYPERDRIVE_ID` と置き換える。

### 5. 設定を書く

`deploy/cloudflare/wrangler.jsonc` の次の場所を直す。

| 場所 | 値 |
| --- | --- |
| `routes` | コメントを外し、公開ホスト（例：`mail.example.com`）にする |
| `vars.PUBLIC_BASE_URL` | `https://` ＋ 公開ホスト |
| `vars.SES_EVENTS_QUEUE_URL` | 手順 2 の `SesEventsQueueUrl` |
| `vars.MAIL_PROVIDER` | 最初は `console`（送らずにログへ出す）。SES の準備ができたら `ses` |
| `vars.MAX_SEND_RATE` | SES の送信レート（通/秒）。サンドボックスは 1、本番は申請で認められた値 |

送信者名・住所などの法定表示は、デプロイ後に管理画面の「設定」で入れる（DB に保存される）。

### 6. 秘密値を入れる

秘密値は `wrangler.jsonc` に書かず、1 つずつ入れる（入力を求められるので、そこに貼る）。

```bash
npx wrangler secret put TOKEN_SECRET -c deploy/cloudflare/wrangler.jsonc
```

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID -c deploy/cloudflare/wrangler.jsonc
```

```bash
npx wrangler secret put AWS_SECRET_ACCESS_KEY -c deploy/cloudflare/wrangler.jsonc
```

`TOKEN_SECRET` は 32 文字以上のランダムな文字列（例：`openssl rand -base64 48` の結果）。**あとで変えると、送ったメールの配信停止リンクなどが使えなくなる**ので、パスワードマネージャーに保存しておく。

管理画面のログイン情報は、手元で作ってから入れる。

```bash
pnpm tsuzuri admin:setup
```

`.env` に書かれた `ADMIN_PASSWORD_HASH` と `ADMIN_TOTP_SECRET` の値を、それぞれ入れる。

```bash
npx wrangler secret put ADMIN_PASSWORD_HASH -c deploy/cloudflare/wrangler.jsonc
```

```bash
npx wrangler secret put ADMIN_TOTP_SECRET -c deploy/cloudflare/wrangler.jsonc
```

入れ終わったら、手元の `.env` から `ADMIN_TOTP_SECRET` を消す（認証アプリに登録済みなら、もう要らない）。

### 7. デプロイ

```bash
pnpm cf:deploy
```

`https://<公開ホスト>/health` が `ok` を返し、`/admin` でログインできれば完了。動きは次で見られる。

```bash
npx wrangler tail -c deploy/cloudflare/wrangler.jsonc
```

### 8. 特典ファイルを置く

フォームの `lead_magnet`（例：`magnets/seo.pdf`）と同じキーで R2 に置く。

```bash
npx wrangler r2 object put tsuzuri-files/magnets/seo.pdf --file ./seo.pdf --remote -c deploy/cloudflare/wrangler.jsonc
```

## 更新

コードを更新したら `pnpm cf:deploy`。DB の構造が変わる更新（`packages/db/migrations` に新しいファイルがある）では、**デプロイの前に** `pnpm tsuzuri sync` を実行する（Worker はマイグレーションを流さない）。

## バックアップ

毎晩 3:00 に、主要な表を R2 の `tsuzuri-backups/daily/<日付>/` に書き出す（`BACKUP_KEEP_DAYS` 日保存、既定は 30 日）。取り出すときは次のとおり。

```bash
npx wrangler r2 object get tsuzuri-backups/daily/2026-11-29/contacts.ndjson.gz --remote -c deploy/cloudflare/wrangler.jsonc
```

Supabase 側のバックアップ（Pro プランの自動バックアップ）とあわせて使う。

## 手元で Workers の動きを試す

手元の PostgreSQL（または `pnpm tsuzuri dev` を使わずに立てた DB）に `pnpm tsuzuri sync` を流してから、Hyperdrive の代わりにその接続先を渡して起動する。秘密値は `deploy/cloudflare/.dev.vars`（コミットされない）に書く。

```bash
# deploy/cloudflare/.dev.vars
TOKEN_SECRET=<32 文字以上>
PUBLIC_BASE_URL=http://localhost:8787
```

```bash
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgres://postgres:postgres@127.0.0.1:5432/postgres" pnpm cf:dev
```

毎分の処理は `http://localhost:8787/__scheduled?cron=*+*+*+*+*`、毎晩の処理は `http://localhost:8787/__scheduled?cron=0+18+*+*+*` を開くと 1 回動く。

## 料金の目安

| サービス | 目安 |
| --- | --- |
| Cloudflare Workers Paid | 月 5 ドル（毎分の Cron と通常のアクセスは、含まれる回数の範囲に収まる見込み） |
| Hyperdrive | Workers Paid に含まれる |
| R2 | 10GB まで無料（特典ファイルとバックアップなら収まる見込み） |
| Supabase | Free は 0 ドル（使われないと止まることがある）。Pro は月 25 ドル |
| Amazon SES | 送信数に応じて（管理画面の「料金の目安」） |
