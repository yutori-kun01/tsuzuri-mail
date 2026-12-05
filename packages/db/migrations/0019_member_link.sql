-- 会員サイト（greed-learning）との連携
-- 連携の設定は 1 件だけ。共通鍵はアプリの秘密鍵で暗号化して保存する（平文は置かない）
CREATE TABLE member_link (
  id                 smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  site_url           text,                 -- 会員サイトの URL（https://... 末尾スラッシュなし）
  secret_sealed      text,                 -- 共通鍵（暗号化済み）
  pairing_token_hash text,                 -- 発行中の連携コードの鍵のハッシュ
  pairing_expires_at timestamptz,
  linked_at          timestamptz,
  last_sync_at       timestamptz,
  last_error         text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- 会員パスコードを渡した読者。パスコードの平文は保存しない（秘密鍵と contact id から毎回作る）
-- 読者を削除しても会員サイトへ「削除済み」を伝えるため、contacts への外部キーは張らない
CREATE TABLE member_passcodes (
  contact_id    uuid PRIMARY KEY,
  code_hash     text NOT NULL UNIQUE,
  issued_at     timestamptz NOT NULL DEFAULT now(),
  synced_digest text,                      -- 会員サイトへ最後に送ったタグの状態の要約
  synced_at     timestamptz
);
