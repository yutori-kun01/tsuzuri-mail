# テスト環境（AWS Lambda 版）

本番と同じ AWS アカウントに、別のスタック `TsuzuriStaging` として作る。
DB・SSM の置き場所・設定セット・キュー・バケットはすべて本番と別。SES の送信ドメイン（ID）だけは本番のものを使う。

| | 本番 | テスト環境 |
| --- | --- | --- |
| スタック | `Tsuzuri` | `TsuzuriStaging` |
| SSM の置き場所 | `tsuzuri:paramPrefix`（例 `/tsuzuri/`） | `/tsuzuri-staging/`（`tsuzuri:stagingParamPrefix` で変更可） |
| SES 設定セット | `tsuzuri` | `tsuzuri-staging` |
| 公開ホスト | `tsuzuri:publicHost` | `tsuzuri:stagingPublicHost`（空なら API Gateway の URL） |

## 1. DB を用意する

本番とは別の PostgreSQL（例：Supabase の別プロジェクト）を用意し、マイグレーションを流す。

```bash
DATABASE_URL='（テスト用 DB の接続文字列）' pnpm tsuzuri migrate
```

## 2. SSM に秘密値を置く

`/tsuzuri-staging/` の下に、本番と同じ名前で置く（値は本番と別にする。特に `token-secret`）。
置く名前は [aws-runbook.md](aws-runbook.md) の本番の手順と同じ（`/tsuzuri/` を `/tsuzuri-staging/` に読み替える）。
管理画面のログイン情報は、置き場所を指定して作る（指定しないと本番の `/tsuzuri/` に書かれる）。

```bash
pnpm tsuzuri admin:setup --ssm --param-prefix /tsuzuri-staging/
```

## 3. デプロイ

```bash
cd infra
```

```bash
npx cdk deploy -c tsuzuri:hosting=lambda -c tsuzuri:stage=staging TsuzuriStaging
```

出力の API の URL（または `tsuzuri:stagingPublicHost`）をテスト環境の公開 URL として使う。

## 4. 会員サイト（greed-learning）のテスト環境とつなぐ

1. テスト環境の管理画面「会員サイト連携」で連携コードを発行する
2. greed-learning のテスト環境（`greed-learning-staging`）の「サイト設定 → tsuzuri-mail 連携」に貼る
3. 流れは [member-link.md](member-link.md)

SES がサンドボックスの間は、SES で検証済みのアドレスにしか届かない。テストには自分の検証済みアドレスを使う。
