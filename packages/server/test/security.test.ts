import { PGlite } from "@electric-sql/pglite";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../src/migrate.js";
import { runDoctor } from "../src/services/doctor.js";
import { createEnv, pgliteDb } from "./helpers.js";

describe("Supabase のデータ API から表に触れない", () => {
  it("anon / authenticated に付いた権限を取り上げ、全部の表で RLS を有効にする", async () => {
    const pg = new PGlite();
    const db = pgliteDb(pg);
    // Supabase と同じように、データ API のロールがあり、表に権限が付いている状態を作る
    await pg.exec("CREATE ROLE anon; CREATE ROLE authenticated;");
    const before = mkdtempSync(join(tmpdir(), "tz-mig-"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "0020")) copyFileSync(join(MIGRATIONS_DIR, f), join(before, f));
    await migrate(db, before, async (sql) => void (await pg.exec(sql)));
    await pg.exec("GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated;");
    const grants = async () =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee IN ('anon','authenticated') AND table_schema = 'public'"))[0]!.n;
    expect(await grants()).toBeGreaterThan(0);

    await migrate(db, undefined, async (sql) => void (await pg.exec(sql)));
    expect(await grants()).toBe(0);
    const noRls = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity");
    expect(noRls).toEqual([]);
    // これから作る表にも、自動では権限が付かない
    await pg.exec("CREATE TABLE later_table (id int)");
    expect(await grants()).toBe(0);
  });

  it("doctor が公開されている表と RLS の無い表を知らせる", async () => {
    const env = await createEnv();
    const ok = await runDoctor(env.ctx, { env: {} });
    expect(ok.find((r) => r.name === "DB の公開設定")?.status).toBe("ok");
    expect(ok.find((r) => r.name === "DB の行単位のセキュリティ")?.status).toBe("ok");
    await env.ctx.db.query("CREATE ROLE anon");
    await env.ctx.db.query("GRANT SELECT ON contacts TO anon");
    await env.ctx.db.query("CREATE TABLE new_table (id int)");
    const bad = await runDoctor(env.ctx, { env: {} });
    expect(bad.find((r) => r.name === "DB の公開設定")).toMatchObject({ status: "fail" });
    expect(bad.find((r) => r.name === "DB の公開設定")!.detail).toContain("contacts");
    expect(bad.find((r) => r.name === "DB の行単位のセキュリティ")!.detail).toContain("new_table");
  });
});
