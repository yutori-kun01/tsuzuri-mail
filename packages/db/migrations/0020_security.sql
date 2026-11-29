-- ログインの失敗の記録に、どの方法での失敗かを持たせる。
-- パスワードのロックはパスワードの失敗だけで数える（パスキーは総当たりで破れないので、ロックの対象にしない）
ALTER TABLE admin_login_failures ADD COLUMN method text NOT NULL DEFAULT 'password' CHECK (method IN ('password','passkey'));

-- Supabase のデータ API（PostgREST / GraphQL）から、この表たちに触れないようにする。
-- Supabase では、SQL で public に作った表に anon・authenticated へ読み書きの権限が自動で付くことがある。
-- tsuzuri はデータ API を使わない（Hyperdrive で表の持ち主として直接つなぐ）ので、
--   1) その権限を取り上げ、これから作る表にも付かないようにする
--   2) 行単位のセキュリティ（RLS）を有効にして、ポリシーを作らない（＝持ち主以外は 1 行も見えない）
-- 持ち主（マイグレーションを流したロール）は RLS の対象外なので、アプリの動きは変わらない。
-- Supabase 以外（素の PostgreSQL、テストの PGlite）では、anon などのロールが無いので 1) は何もしない。
DO $$
DECLARE
  r record;
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', current_schema(), role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', current_schema(), role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', current_schema(), role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', current_schema(), role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', current_schema(), role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', current_schema(), role_name);
    END IF;
  END LOOP;
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.tablename);
  END LOOP;
END $$;
