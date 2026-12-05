import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { decodePairingCode, memberPasscode, passcodeHash, signedHeaders } from "@tsuzuri/core";
import { createApp } from "../src/http/app.js";
import { syncContent } from "../src/services/content.js";
import { issuePairingCode, syncMembers, type Fetch } from "../src/services/member-link.js";
import { sendMessage } from "../src/services/sending.js";
import { scheduleDueSteps } from "../src/services/sequences.js";
import { confirm, subscribe } from "../src/services/subscription.js";
import { createEnv, type TestEnv } from "./helpers.js";

const SITE = "https://learn.example.com";

async function writeContent(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tsuzuri-member-"));
  await mkdir(join(root, "forms"), { recursive: true });
  await mkdir(join(root, "sequences", "course"), { recursive: true });
  await writeFile(join(root, "forms", "course.md"), "---\nname: 講座の申し込み\nsequence: course\n---\n[登録を完了する](%confirm%)");
  await writeFile(join(root, "sequences", "course", "_sequence.md"), "---\nname: 講座案内\nstatus: active\n---\n");
  await writeFile(
    join(root, "sequences", "course", "01_pass.md"),
    "---\nsubject: 会員サイトのご案内\ndelay_days: 0\n---\n会員サイト：%会員サイト%\n\nパスコード：%会員パスコード%\n\n[配信解除](%cancel%)",
  );
  return root;
}

let env: TestEnv;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  env = await createEnv();
  expect((await syncContent(env.ctx.db, await writeContent())).problems).toEqual([]);
  app = createApp(async () => env.ctx, { enqueue: async () => undefined });
});

async function pair(): Promise<string> {
  const { code } = await issuePairingCode(env.ctx);
  const decoded = decodePairingCode(code)!;
  expect(decoded.url).toBe("https://mail.example.com");
  const res = await app.request("/api/member-link/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: decoded.token, siteUrl: `${SITE}/admin/settings` }),
  });
  expect(res.status).toBe(200);
  const { secret } = (await res.json()) as { secret: string };
  // 連携コードは 1 回しか使えない
  const again = await app.request("/api/member-link/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: decoded.token, siteUrl: SITE }),
  });
  expect(again.status).toBe(403);
  return secret;
}

async function signedPost(secret: string, path: string, payload: unknown) {
  const body = JSON.stringify(payload);
  return app.request(path, { method: "POST", headers: signedHeaders(secret, body, Math.floor(env.ctx.now().getTime() / 1000)), body });
}

/** 登録して確認し、パスコード入りの 1 通目を送る */
async function signupAndSend(): Promise<{ contactId: string; html: string }> {
  const sub = await subscribe(env.ctx, { formSlug: "course", email: "reader@example.com" });
  if (sub.status !== "confirmation-sent") throw new Error(sub.status);
  await sendMessage(env.ctx, sub.messageId);
  const token = /https:\/\/mail\.example\.com\/confirm\/([^"<\s]+)/.exec(env.provider.sent[0]!.html)![1]!;
  expect((await confirm(env.ctx, token)).status).toBe("confirmed");
  const [id] = await scheduleDueSteps(env.ctx);
  const outcome = await sendMessage(env.ctx, id!);
  const [c] = await env.ctx.db.query<{ id: string }>("SELECT id FROM contacts LIMIT 1");
  return { contactId: c!.id, html: outcome === "sent" ? env.provider.sent.at(-1)!.html : "" };
}

async function addTag(contactId: string, name: string) {
  const [t] = await env.ctx.db.query<{ id: string }>("INSERT INTO tags (name, category) VALUES ($1, 'cust') ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id", [name]);
  await env.ctx.db.query("INSERT INTO contact_tags (contact_id, tag_id, reason) VALUES ($1, $2, 'manual') ON CONFLICT DO NOTHING", [contactId, t!.id]);
}

function recorder(status = 200) {
  const calls: { url: string; body: { members: { contactId: string; deleted: boolean; tags: string[] }[] } }[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: status < 300, status };
  };
  return { calls, f };
}

describe("会員サイト連携", () => {
  it("連携前は、パスコード入りのメールを送らずに失敗として残す", async () => {
    const { html } = await signupAndSend();
    expect(html).toBe("");
    const [m] = await env.ctx.db.query<{ status: string; error: string }>("SELECT status, error FROM messages WHERE kind <> 'optin'");
    expect(m).toMatchObject({ status: "failed", error: "member site is not linked" });
  });

  it("連携後は、読者ごとのパスコードと会員サイトの URL をメールに差し込む", async () => {
    await pair();
    const { contactId, html } = await signupAndSend();
    expect(html).toContain(memberPasscode(env.ctx.secret, contactId));
    expect(html).toContain(`${SITE}/redeem`);
    const [row] = await env.ctx.db.query<{ code_hash: string }>("SELECT code_hash FROM member_passcodes WHERE contact_id = $1", [contactId]);
    expect(row!.code_hash).toBe(passcodeHash(memberPasscode(env.ctx.secret, contactId)));
  });

  it("署名が正しい照会にだけ、読者の id・タグ・フォーム名を返す", async () => {
    const secret = await pair();
    const { contactId } = await signupAndSend();
    await addTag(contactId, "member:basic");
    const code = memberPasscode(env.ctx.secret, contactId);

    const res = await signedPost(secret, "/api/member-link/redeem", { codeHash: passcodeHash(code.toLowerCase()) });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { contactId: string; tags: string[]; sources: string[] };
    expect(json.contactId).toBe(contactId);
    expect(json.tags).toContain("member:basic");
    expect(json.sources).toEqual(["講座の申し込み"]);
    expect(JSON.stringify(json)).not.toContain("reader@example.com");

    expect((await signedPost(secret, "/api/member-link/redeem", { codeHash: passcodeHash("AAAAA-AAAAA") })).status).toBe(404);
    expect((await signedPost("x".repeat(43), "/api/member-link/redeem", { codeHash: passcodeHash(code) })).status).toBe(401);
    const tags = await signedPost(secret, "/api/member-link/tags", {});
    expect(((await tags.json()) as { tags: string[] }).tags).toContain("member:basic");
  });

  it("タグが変わった読者だけを会員サイトへ送り、削除された読者は削除済みとして送る", async () => {
    await pair();
    const { contactId } = await signupAndSend();
    const r = recorder();

    expect((await syncMembers(env.ctx, r.f)).sent).toBe(1);
    expect(r.calls[0]!.url).toBe(`${SITE}/api/integrations/tsuzuri/sync`);
    expect(r.calls[0]!.body.members[0]).toMatchObject({ contactId, deleted: false });

    expect((await syncMembers(env.ctx, r.f)).sent).toBe(0); // 変わっていなければ送らない

    await addTag(contactId, "member:basic");
    await syncMembers(env.ctx, r.f);
    expect(r.calls.at(-1)!.body.members[0]!.tags).toContain("member:basic");

    await env.ctx.db.query("DELETE FROM contact_tags WHERE contact_id = $1", [contactId]);
    await syncMembers(env.ctx, r.f);
    expect(r.calls.at(-1)!.body.members[0]!.tags).toEqual([]);

    await env.ctx.db.query("DELETE FROM consents WHERE channel_id IN (SELECT id FROM channels WHERE contact_id = $1)", [contactId]);
    await env.ctx.db.query("DELETE FROM contacts WHERE id = $1", [contactId]);
    await syncMembers(env.ctx, r.f);
    expect(r.calls.at(-1)!.body.members[0]).toMatchObject({ contactId, deleted: true, tags: [] });
    expect(await env.ctx.db.query("SELECT 1 FROM member_passcodes")).toEqual([]);
  });

  it("会員サイトが受け取れなかったときは、次の回にもう一度送る", async () => {
    await pair();
    await signupAndSend();
    const failing = recorder(500);
    expect((await syncMembers(env.ctx, failing.f)).error).toContain("500");
    const [link] = await env.ctx.db.query<{ last_error: string }>("SELECT last_error FROM member_link");
    expect(link!.last_error).toContain("500");
    const ok = recorder();
    expect((await syncMembers(env.ctx, ok.f)).sent).toBe(1);
  });

  it("期限切れの連携コードでは連携できない", async () => {
    const { code } = await issuePairingCode(env.ctx);
    env.advanceDays(1);
    const res = await app.request("/api/member-link/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: decodePairingCode(code)!.token, siteUrl: SITE }),
    });
    expect(res.status).toBe(403);
  });
});
