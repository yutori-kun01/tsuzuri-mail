import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { MIGRATIONS_DIR, migrate, pgConfig } from "../src/db.js";
import { pgliteDb } from "./helpers.js";

// テスト専用の自己署名証明書（秘密鍵は破棄済み。どこにも信頼されていない）
const testCa = readFileSync(new URL("./fixtures/test-ca.crt", import.meta.url), "utf8");
const testCaSha256 = new X509Certificate(testCa).fingerprint256;

describe("pgConfig", () => {
  const url = "postgres://user:pw@db.example.com:6543/postgres?sslmode=require";

  it("leaves the connection string alone without a CA", () => {
    expect(pgConfig(url)).toEqual({ max: 3, connectionString: url });
  });

  it("verifies the server certificate against the given CA and drops sslmode", () => {
    const c = pgConfig(url, { ca: testCa, max: 2 });
    expect(c.max).toBe(2);
    expect(c.connectionString).toBe("postgres://user:pw@db.example.com:6543/postgres");
    expect(c.ssl).toEqual({ ca: testCa, rejectUnauthorized: true });
  });

  it("accepts the pinned fingerprint in any notation and rejects a different one", () => {
    expect(() => pgConfig(url, { ca: testCa, caSha256: testCaSha256 })).not.toThrow();
    expect(() => pgConfig(url, { ca: testCa, caSha256: testCaSha256.replace(/:/g, "").toLowerCase() })).not.toThrow();
    expect(() =>
      pgConfig(url, { ca: testCa, caSha256: "807025AD50D4ED219D2C9C7D299C004F824EB00CF7F65AFEF607D07B72E6CAFA" }),
    ).toThrow(/fingerprint/);
  });
});

describe("MIGRATIONS_DIR", () => {
  it("is a real filesystem path (works on Windows too)", () => {
    expect(MIGRATIONS_DIR.startsWith("file:")).toBe(false);
    expect(existsSync(MIGRATIONS_DIR)).toBe(true);
  });
});

describe("lockDownPublicApi", () => {
  it("enables RLS on every table and strips Supabase API roles, without blocking the owner", async () => {
    const pg = new PGlite();
    // Supabase の Data API が使う役割を再現する
    await pg.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;`);
    const db = pgliteDb(pg);
    await migrate(db, undefined, async (sql) => void (await pg.exec(sql)));

    const open = await db.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity`,
    );
    expect(open).toEqual([]);

    const grants = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee IN ('anon','authenticated')`,
    );
    expect(grants[0]!.n).toBe(0);

    // 2 回目も壊れない。持ち主はこれまでどおり読み書きできる
    await migrate(db, undefined, async (sql) => void (await pg.exec(sql)));
    await expect(db.query("SELECT count(*) FROM contacts")).resolves.toBeTruthy();

    await pg.exec("SET ROLE anon");
    await expect(pg.query("SELECT * FROM contacts")).rejects.toThrow(/permission denied/);
    await pg.close();
  });
});
