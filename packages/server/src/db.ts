import { X509Certificate } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/** DB への最小限のインターフェース。本番は pg、テストは PGlite で実装する。 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** 渡した関数をトランザクション内で実行する。入れ子の呼び出しは外側のトランザクションに合流する。 */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

export interface PgOptions {
  max?: number;
  /** サーバー証明書を検証する CA（PEM）。Supabase のように独自の CA を使うサービス向け */
  ca?: string;
  /** CA の SHA-256 指紋（例 80:70:25:...）。指定すると、違う CA が渡されたときに接続しない */
  caSha256?: string;
}

/** 指紋の表記ゆれ（コロンの有無、大文字小文字）をそろえる */
function normalizeFingerprint(f: string): string {
  return f.replace(/[^0-9a-f]/gi, "").toUpperCase();
}

/**
 * pg の接続設定を作る。CA を渡した場合は、接続文字列の sslmode などを取り除き、
 * 「証明書とホスト名を必ず検証する」設定を明示する（検証を無効にする設定は使わない）。
 */
export function pgConfig(connectionString: string, opts: PgOptions = {}): pg.PoolConfig {
  const base: pg.PoolConfig = { max: opts.max ?? 3 };
  if (!opts.ca) return { ...base, connectionString };
  if (opts.caSha256) {
    const actual = new X509Certificate(opts.ca).fingerprint256;
    if (normalizeFingerprint(actual) !== normalizeFingerprint(opts.caSha256)) {
      throw new Error("database CA fingerprint does not match DATABASE_CA_SHA256");
    }
  }
  const u = new URL(connectionString);
  for (const k of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) u.searchParams.delete(k);
  return { ...base, connectionString: u.toString(), ssl: { ca: opts.ca, rejectUnauthorized: true } };
}

export function pgDb(connectionString: string, opts: PgOptions = {}): Db & { end(): Promise<void> } {
  const pool = new pg.Pool(pgConfig(connectionString, opts));
  const onClient = (client: pg.PoolClient): Db => ({
    async query(sql, params) {
      return (await client.query(sql, params as unknown[])).rows;
    },
    transaction: (fn) => fn(onClient(client)),
  });
  return {
    async query(sql, params) {
      return (await pool.query(sql, params as unknown[])).rows;
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(onClient(client));
        await client.query("COMMIT");
        return result;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    end: () => pool.end(),
  };
}

// fileURLToPath を使う（Windows のドライブ名や日本語などを含むパスを正しく扱うため）
// Cloudflare Workers では import.meta.url が file: でないので空にする（Workers ではマイグレーションを流さない）
export const MIGRATIONS_DIR = migrationsDir();

function migrationsDir(): string {
  try {
    return fileURLToPath(new URL("../../db/migrations/", import.meta.url));
  } catch {
    return "";
  }
}

/** 未適用のマイグレーションを名前順に適用する。 */
export async function migrate(db: Db, dir = MIGRATIONS_DIR, exec?: (sql: string) => Promise<void>): Promise<string[]> {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const done: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = await readFile(join(dir, f), "utf8");
    if (exec) {
      // PGlite など：複数文は exec で流す（exec 側の都合でトランザクションは張らない）
      await exec(sql);
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
    } else {
      // pg：パラメータなしのクエリは複数文をそのまま流せる
      await db.transaction(async (tx) => {
        await tx.query(sql);
        await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
      });
    }
    done.push(f);
  }
  await lockDownPublicApi(db);
  return done;
}

/**
 * Supabase の Data API（PostgREST）から表を読めないようにする。
 * このアプリは DB に直接つなぐ（表の持ち主として RLS の対象外）ので、Data API は使わない。
 * - 自分が持ち主の表はすべて RLS を有効にする（ポリシーを作らないので、anon・authenticated からは 1 行も見えない）
 * - anon・authenticated の権限を外し、今後作る表・シーケンス・関数にも付かないようにする
 * Supabase 以外の PostgreSQL では anon などの役割が無いので、RLS の有効化だけになる（持ち主の動きは変わらない）。
 * 新しい表にも効くよう、マイグレーションのたびに流す（何度流しても同じ結果）。
 */
export const LOCK_DOWN_PUBLIC_API_SQL = `DO $$
DECLARE
  t record;
  r text;
BEGIN
  FOR t IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
      AND pg_has_role(current_user, c.relowner, 'USAGE')
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.relname);
  END LOOP;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', current_schema(), r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', current_schema(), r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', current_schema(), r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', current_schema(), r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', current_schema(), r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', current_schema(), r);
    END IF;
  END LOOP;
END
$$`;

export async function lockDownPublicApi(db: Db): Promise<void> {
  await db.query(LOCK_DOWN_PUBLIC_API_SQL);
}
