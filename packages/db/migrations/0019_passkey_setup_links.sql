-- パスキーだけで管理画面を使う設定（Cloudflare の無料プランなど）で、最初のパスキーを登録するための使い捨てリンク。
-- `pnpm tsuzuri admin:passkey-link` が DB に直接書く。リンクの文字列そのものは保存せず、SHA-256 だけを持つ。
CREATE TABLE admin_setup_links (
  token_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

-- 何回かに分けて進める定期処理の続きの位置（Cloudflare の無料プランで、スコアの再計算を毎分少しずつ進めるため）
CREATE TABLE job_cursors (
  name       text PRIMARY KEY,
  cursor     text NOT NULL,
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
