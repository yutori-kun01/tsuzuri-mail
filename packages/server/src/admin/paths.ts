/**
 * 管理画面の URL のパス（既定は /admin）。
 * 本番では ADMIN_PATH で、推測されにくいパス（pnpm tsuzuri admin:path で作る）に変える。
 * Cloudflare Access はこのパスにかける。パスを隠すのは補助で、守りの本体は Access とログイン。
 */
const DEFAULT = "/admin";
let base = DEFAULT;

/** 読者向けのページが使うパス（管理画面のパスにしてはいけない） */
const RESERVED = ["f", "u", "p", "c", "o", "d", "r", "w", "api", "hooks", "files", "legal", "confirm", "sent", "health", "cdn-cgi"];

export const ADMIN_PATH_PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9_-]{4,63}$/;

/** パスとして使えるか（使えないときは理由を返す） */
export function adminPathProblem(p: string): string | undefined {
  if (!ADMIN_PATH_PATTERN.test(p)) return "管理画面のパスは / で始まり、英数字・ハイフン・下線で 5〜64 文字にしてください（例 /tsuzuri-platen-R7k2mQ9xLp）";
  if (RESERVED.includes(p.slice(1).toLowerCase())) return `${p} は読者向けのページが使うので、管理画面のパスにできません`;
  return undefined;
}

/** 起動時に 1 回だけ呼ぶ（Worker・VPS・手元の dev）。テストでは既定の /admin のまま */
export function setAdminBase(p: string | undefined): void {
  const v = (p ?? "").trim().replace(/\/$/, "");
  if (!v) {
    base = DEFAULT;
    return;
  }
  const problem = adminPathProblem(v);
  if (problem) throw new Error(problem);
  base = v;
}

/** 管理画面の中の URL（例 A("/settings") → /tsuzuri-…/settings） */
export function A(path = ""): string {
  return base + path;
}

/** ログなどに出すとき、管理画面のパスを伏せる */
export function maskAdminPath(path: string): string {
  return path === base || path.startsWith(`${base}/`) ? `/(admin)${path.slice(base.length)}` : path;
}

/** タイプライター・原稿まわりの言葉（つづりらしさのため。秘密さは後ろのランダムな文字で持つ） */
const WORDS = ["platen", "ribbon", "carriage", "typebar", "margin", "inkwell", "quill", "manuscript", "draft", "shosai", "genko", "fude"];
const ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"; // 見間違えやすい 0O1lI を除く

/**
 * 推測されにくい管理画面のパスを作る（例 /tsuzuri-platen-R7k2mQ9xLpWd）。
 * ランダムな部分は 12 文字（約 70 ビット）。大文字・小文字・数字を必ず含める。
 */
export function generateAdminPath(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  for (;;) {
    const bytes = random(13);
    const word = WORDS[bytes[0]! % WORDS.length]!;
    // 偏りを避けるため、文字数の倍数に収まる値だけを使う
    const limit = 256 - (256 % ALNUM.length);
    const chars = [...bytes.subarray(1)].filter((b) => b < limit).map((b) => ALNUM[b % ALNUM.length]);
    if (chars.length < 12) continue;
    const tail = chars.slice(0, 12).join("");
    if (!/[A-Z]/.test(tail) || !/[a-z]/.test(tail) || !/[0-9]/.test(tail)) continue;
    return `/tsuzuri-${word}-${tail}`;
  }
}
