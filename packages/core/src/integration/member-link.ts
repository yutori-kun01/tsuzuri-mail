import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * 会員サイト（greed-learning）との連携に使う純粋関数。
 *
 * - 会員パスコード：読者ごとに 1 つ。秘密鍵と contact id から決まるので平文は保存しない。
 *   会員サイトには SHA-256 のハッシュだけを渡し、1 回使ったら会員サイト側で使用済みにする。
 * - 連携コード：管理画面で発行し、会員サイトの管理画面に貼る。両方の管理画面に入れる人だけが連携できる。
 * - 署名：連携後のやり取りは共通鍵の HMAC とタイムスタンプで確かめる。
 */

/** 読み間違えやすい I・L・O・U を除いた 32 文字（Crockford Base32） */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function base32(bytes: Uint8Array, length: number): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      out += ALPHABET[(buffer >> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
    if (out.length >= length) break;
  }
  return out;
}

/** 読者ごとの会員パスコード（例 7K3QF-M9X2A）。同じ読者には何度でも同じ値を返す */
export function memberPasscode(secret: string, contactId: string): string {
  if (secret.length < 32) throw new Error("secret must be at least 32 characters");
  const mac = createHmac("sha256", secret).update(`member-passcode:${contactId}`).digest();
  const code = base32(mac, 10);
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** 入力されたパスコードの表記ゆれ（小文字・ハイフン・空白・O と 0 など）をそろえる */
export function normalizePasscode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** 会員サイトに渡す・照合に使うハッシュ（正規化してから SHA-256、16 進） */
export function passcodeHash(code: string): string {
  return createHash("sha256").update(normalizePasscode(code)).digest("hex");
}

// ---- 連携コード ----

const PAIRING_PREFIX = "tzl1.";

export interface PairingCode {
  /** tsuzuri の公開 URL（https://... 末尾スラッシュなし） */
  url: string;
  /** 一度だけ使える鍵 */
  token: string;
}

export function encodePairingCode(p: PairingCode): string {
  return PAIRING_PREFIX + Buffer.from(JSON.stringify({ u: p.url, t: p.token })).toString("base64url");
}

export function decodePairingCode(code: string): PairingCode | undefined {
  const trimmed = code.trim();
  if (!trimmed.startsWith(PAIRING_PREFIX)) return undefined;
  try {
    const v = JSON.parse(Buffer.from(trimmed.slice(PAIRING_PREFIX.length), "base64url").toString()) as { u?: unknown; t?: unknown };
    if (typeof v.u !== "string" || typeof v.t !== "string" || !/^https:\/\//.test(v.u) || v.t.length < 20) return undefined;
    return { url: v.u.replace(/\/$/, ""), token: v.t };
  } catch {
    return undefined;
  }
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// ---- 署名 ----

/** 署名の有効期間（秒）。時計のずれとリプレイを見込んだ幅 */
export const SIGNATURE_MAX_SKEW_SECONDS = 300;

export const SIGNATURE_HEADER = "x-tsuzuri-signature";
export const TIMESTAMP_HEADER = "x-tsuzuri-timestamp";

export function signBody(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function verifyBody(
  secret: string,
  timestampRaw: string | undefined,
  signature: string | undefined,
  body: string,
  nowSeconds: number,
): boolean {
  if (!secret || !timestampRaw || !signature) return false;
  const ts = Number(timestampRaw);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > SIGNATURE_MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(signBody(secret, ts, body));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 署名付きリクエストのヘッダー */
export function signedHeaders(secret: string, body: string, nowSeconds: number): Record<string, string> {
  return {
    "content-type": "application/json",
    [TIMESTAMP_HEADER]: String(nowSeconds),
    [SIGNATURE_HEADER]: signBody(secret, nowSeconds, body),
  };
}

// ---- 共通鍵の保存（DB には暗号化して置く） ----

function keyFrom(appSecret: string): Buffer {
  return createHash("sha256").update(`member-link-key:${appSecret}`).digest();
}

export function sealSecret(value: string, appSecret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(appSecret), iv);
  const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}

export function openSealedSecret(sealed: string, appSecret: string): string | undefined {
  const [iv, tag, data] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  if (!iv || !tag || !data) return undefined;
  try {
    const d = createDecipheriv("aes-256-gcm", keyFrom(appSecret), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** 会員サイトへ送るタグの状態の要約（変わったときだけ送るため） */
export function tagDigest(tags: readonly string[], deleted: boolean): string {
  return sha256Hex(JSON.stringify({ t: [...tags].sort(), d: deleted }));
}
