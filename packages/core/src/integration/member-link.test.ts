import { describe, expect, it } from "vitest";
import {
  decodePairingCode,
  encodePairingCode,
  memberPasscode,
  normalizePasscode,
  openSealedSecret,
  passcodeHash,
  sealSecret,
  signBody,
  tagDigest,
  verifyBody,
} from "./member-link.js";

const secret = "s".repeat(40);

describe("会員パスコード", () => {
  it("読者ごとに決まった値で、別の読者とは違う", () => {
    const a = memberPasscode(secret, "c1");
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(memberPasscode(secret, "c1")).toBe(a);
    expect(memberPasscode(secret, "c2")).not.toBe(a);
    expect(memberPasscode("t".repeat(40), "c1")).not.toBe(a);
  });

  it("小文字・空白・ハイフンなし・O/0 の打ち間違いでも同じハッシュになる", () => {
    const code = memberPasscode(secret, "c1");
    const typed = ` ${code.toLowerCase().replace("-", "")} `.replace(/0/g, "o");
    expect(passcodeHash(typed)).toBe(passcodeHash(code));
    expect(normalizePasscode("ab-cd")).toBe("ABCD");
  });

  it("短い秘密鍵は使わない", () => {
    expect(() => memberPasscode("short", "c1")).toThrow();
  });
});

describe("連携コード", () => {
  it("URL と鍵を往復できる", () => {
    const code = encodePairingCode({ url: "https://mail.example.com/", token: "x".repeat(43) });
    expect(decodePairingCode(code)).toEqual({ url: "https://mail.example.com", token: "x".repeat(43) });
  });

  it("壊れたコードや http の URL は受け付けない", () => {
    expect(decodePairingCode("abc")).toBeUndefined();
    expect(decodePairingCode("tzl1.!!!")).toBeUndefined();
    expect(decodePairingCode(encodePairingCode({ url: "http://mail.example.com", token: "x".repeat(43) }))).toBeUndefined();
  });
});

describe("署名", () => {
  it("正しい署名だけを通す", () => {
    const sig = signBody(secret, 1000, '{"a":1}');
    expect(verifyBody(secret, "1000", sig, '{"a":1}', 1100)).toBe(true);
    expect(verifyBody(secret, "1000", sig, '{"a":2}', 1100)).toBe(false);
    expect(verifyBody("k".repeat(40), "1000", sig, '{"a":1}', 1100)).toBe(false);
  });

  it("古すぎる・未来すぎるタイムスタンプは通さない", () => {
    const sig = signBody(secret, 1000, "{}");
    expect(verifyBody(secret, "1000", sig, "{}", 1000 + 301)).toBe(false);
    expect(verifyBody(secret, "1000", sig, "{}", 1000 - 301)).toBe(false);
    expect(verifyBody(secret, undefined, sig, "{}", 1000)).toBe(false);
  });
});

describe("共通鍵の保存", () => {
  it("暗号化して戻せる。鍵が違えば戻せない", () => {
    const sealed = sealSecret("shared-key", secret);
    expect(sealed).not.toContain("shared-key");
    expect(openSealedSecret(sealed, secret)).toBe("shared-key");
    expect(openSealedSecret(sealed, "t".repeat(40))).toBeUndefined();
  });
});

describe("タグの要約", () => {
  it("並び順に左右されない", () => {
    expect(tagDigest(["b", "a"], false)).toBe(tagDigest(["a", "b"], false));
    expect(tagDigest(["a"], false)).not.toBe(tagDigest(["a"], true));
  });
});
