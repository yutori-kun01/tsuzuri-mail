import { createHash } from "node:crypto";
import { escapeHtml } from "@tsuzuri/core";
import { page } from "../http/pages.js";

/**
 * 本文のリンクのサイト（例 ml サブドメイン）に置くファイルを作る（手元の CLI：pnpm tsuzuri site:build、管理画面の「公開ページとドメイン」）。
 * 置き場所の種類（target）ごとに、転送の設定の書き方だけが違う：
 *   apache  … .htaccess（Xserver・ロリポップ・さくらのレンタルサーバーなど、Apache 互換のサーバー）
 *   nginx   … server ブロックに入れる設定（VPS など）
 *   netlify … _redirects と _headers（Netlify・Cloudflare Pages）
 *   vercel  … vercel.json
 *
 * 段階 1：転送の設定だけ。すべてのパスを、同じパスのまま Workers へ転送する。
 *         POST（フォームの送信・古いメールのワンクリック配信停止）は 307、それ以外は 302（301 は使わない：ブラウザが覚えてしまい、段階 2 に戻せない）。
 * 段階 2：確認・配信停止・配信設定の静的なページ ＋ .htaccess。
 *         ページは URL の # の後ろからトークンを読み、Workers の API（/api/...）を呼ぶ。外部のスクリプト・フォントは読み込まない。
 *         計測（/c /o /d）・Web 版（/w）・フォーム（/f）・ファイル（/files）・特商法の表記は、引き続き Workers へ転送する。
 *
 * どちらも、Workers の URL（apiBase）を入れて作る。Workers 側では CORS_ORIGINS にこのサイトのオリジンを入れる（段階 2）。
 */
export interface SiteBuildOptions {
  /** Workers の URL（https://… 末尾スラッシュなし） */
  apiBase: string;
}

export type SiteFiles = Record<string, string>;

/** 置いたページを見分ける印（管理画面の「確かめる」で使う） */
export const SITE_MARK = "tsuzuri-mail reader pages";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");

function checkBase(apiBase: string): string {
  const u = new URL(apiBase);
  if (u.protocol !== "https:" && u.hostname !== "localhost") throw new Error("Workers の URL は https:// で始めてください");
  if (u.pathname !== "/" || u.search || u.hash) throw new Error("Workers の URL はホストまで（パスを付けない）にしてください");
  return u.origin;
}

/** 段階 1 の .htaccess */
export function stage1Htaccess(o: SiteBuildOptions): string {
  const base = checkBase(o.apiBase);
  return `# tsuzuri-mail 段階 1：すべて Workers へ転送する（pnpm tsuzuri xserver:build --stage 1 で作成）
# POST はメソッドを保つ 307、それ以外は 302。query はそのまま引き継がれる。
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^(.*)$ https://%{HTTP_HOST}/$1 [R=302,L]
RewriteCond %{REQUEST_METHOD} =POST
RewriteRule ^(.*)$ ${base}/$1 [R=307,L]
RewriteRule ^(.*)$ ${base}/$1 [R=302,L]
`;
}

/** 段階 2 の .htaccess */
export function stage2Htaccess(o: SiteBuildOptions): string {
  const base = checkBase(o.apiBase);
  return `# tsuzuri-mail 段階 2：読者に見せるページはここ、それ以外は Workers へ（pnpm tsuzuri xserver:build --stage 2 で作成）
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^(.*)$ https://%{HTTP_HOST}/$1 [R=302,L]

# 古いメールのワンクリック配信停止（POST）とフォームの送信は、メソッドを保って Workers へ
RewriteCond %{REQUEST_METHOD} =POST
RewriteRule ^((u|f|r)/.*)$ ${base}/$1 [R=307,L]

# 古いメールのリンク（トークンがパスに入っている）は、トークンを # の後ろに移してこのサイトのページへ
RewriteCond %{REQUEST_URI} !/index\\.html$
RewriteRule ^(confirm|u|p)/([^/]+)$ /$1/#$2 [R=302,NE,L]

# 計測・特典・Web 版・フォーム・ファイル・特商法の表記・送信者情報は Workers へ
RewriteRule ^((c|o|d|w|f|files)/.*)$ ${base}/$1 [R=302,L]
RewriteRule ^(legal(/commerce)?|sent|health)/?$ ${base}/$1 [R=302,L]

<IfModule mod_headers.c>
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "no-referrer"
  Header always set X-Frame-Options "DENY"
</IfModule>
`;
}

/** 読者のページ（インラインのスクリプトはハッシュで許可する CSP を付ける） */
function readerPage(title: string, body: string, script: string, apiOrigin: string): string {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${sha256(script)}'`,
    `connect-src ${apiOrigin}`,
    "img-src data:",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  const head = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}"><meta name="referrer" content="no-referrer"><meta name="generator" content="${SITE_MARK}">`;
  return page(title, `${body}<script>${script}</script>`, head);
}

/** 共通のスクリプト：# の後ろのトークンを読み、アドレス欄からは消す */
const COMMON = (api: string) =>
  `var API=${JSON.stringify(api)};var T=decodeURIComponent((location.hash||"").slice(1));if(T)history.replaceState(null,"",location.pathname);` +
  `function $(i){return document.getElementById(i)}function show(t,m){$("title").textContent=t;$("msg").textContent=m;}` +
  `function call(p,b){return fetch(API+p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),credentials:"omit",referrerPolicy:"no-referrer"}).then(function(r){return r.json().catch(function(){return{ok:false}})})}` +
  `var BAD=["リンクが無効です","メール内のリンクからもう一度お試しください。"];var NET=["通信できませんでした","時間をおいてもう一度お試しください。"];`;

const shell = (extra = "") => `<h1 id="title">読み込み中…</h1><p id="msg"></p>${extra}`;

export function buildReaderPages(o: SiteBuildOptions): SiteFiles {
  const api = checkBase(o.apiBase);
  const confirmJs =
    COMMON(api) +
    `if(!T){show(BAD[0],"お手数ですが、もう一度フォームからご登録ください。")}else{call("/api/confirm",{token:T}).then(function(j){` +
    `if(!j.ok)return show(BAD[0],"お手数ですが、もう一度フォームからご登録ください。");if(j.redirect)return location.replace(j.redirect);` +
    `show("登録が完了しました",j.message||"まもなく最初のメールが届きます。")}).catch(function(){show(NET[0],NET[1])})}`;

  const unsubJs =
    COMMON(api) +
    `var b=$("go");if(!T){show(BAD[0],BAD[1]);b.hidden=true}else{show("配信を停止しますか？","停止すると、今後このメールマガジンは届かなくなります。");` +
    `b.addEventListener("click",function(){b.disabled=true;call("/api/unsubscribe",{token:T}).then(function(j){b.hidden=true;` +
    `if(!j.ok)return show(BAD[0],BAD[1]);show("配信を停止しました","これまでお読みいただき、ありがとうございました。")}).catch(function(){b.disabled=false;show(NET[0],NET[1])})})}`;

  const prefsJs =
    COMMON(api) +
    `var f=$("prefs"),list=$("topics"),sel=$("pause"),save=$("save");function el(t,a,x){var e=document.createElement(t);for(var k in a)e.setAttribute(k,a[k]);if(x)e.textContent=x;return e}` +
    `function load(){call("/api/preferences/get",{token:T}).then(function(j){if(!j.ok)return show(BAD[0],BAD[1]);` +
    `if(j.status==="unsubscribed")return show("配信は停止されています","もう一度受け取りたい場合は、登録フォームからご登録ください。");` +
    `show("配信設定","");list.textContent="";if(j.topics.length)list.appendChild(el("h2",{},"受け取るメール"));` +
    `j.topics.forEach(function(t){var l=el("label",{"class":"choice"});var c=el("input",{type:"checkbox",value:t.id});c.checked=t.subscribed;l.appendChild(c);` +
    `var s=el("span",{});s.appendChild(el("b",{},t.name));if(t.description){s.appendChild(el("br",{}));s.appendChild(el("span",{"class":"muted"},t.description))}l.appendChild(s);list.appendChild(l)});` +
    `sel.textContent="";var until=j.pausedUntil?new Date(j.pausedUntil).toLocaleDateString("ja-JP",{timeZone:"Asia/Tokyo"}):"";` +
    `if(until)sel.appendChild(el("option",{value:"keep",selected:"selected"},"このまま（"+until+" までお休み）"));sel.appendChild(el("option",{value:"0"},until?"お休みを終えて再開する":"お休みしない"));` +
    `j.pauseOptions.forEach(function(d){sel.appendChild(el("option",{value:String(d)},d+" 日間お休みする"))});f.hidden=false}).catch(function(){show(NET[0],NET[1])})}` +
    `if(!T){show(BAD[0],BAD[1])}else{load();save.addEventListener("click",function(){save.disabled=true;` +
    `var ids=[].slice.call(list.querySelectorAll("input:checked")).map(function(c){return c.value});` +
    `call("/api/preferences",{token:T,topics:ids,pause:sel.value}).then(function(j){save.disabled=false;$("saved").hidden=!j.ok;if(!j.ok)show("保存できませんでした","配信が停止されているか、リンクが無効です。")}).catch(function(){save.disabled=false;show(NET[0],NET[1])})})}`;

  return {
    "confirm/index.html": readerPage("登録の確認", shell(), confirmJs, api),
    "u/index.html": readerPage("配信停止", shell(`<button type="button" id="go">配信を停止する</button>`), unsubJs, api),
    "p/index.html": readerPage(
      "配信設定",
      shell(`<div id="prefs" hidden><div id="topics"></div>
<h2>しばらくお休みする</h2><select id="pause"></select>
<p class="muted">お休みの間は、メールマガジンも自動のメールも届きません。期間が終わると自動で再開します。</p>
<button type="button" id="save">保存する</button><p id="saved" class="muted" hidden>保存しました。</p>
<p class="muted">すべてのメールを止める場合は、メールの末尾の「配信停止」からお手続きください。</p></div>`),
      prefsJs,
      api,
    ),
  };
}

export const SITE_TARGETS = ["apache", "nginx", "netlify", "vercel"] as const;
export type SiteTarget = (typeof SITE_TARGETS)[number];

export const TARGET_LABEL: Record<SiteTarget, string> = {
  apache: "Apache 互換（Xserver・ロリポップ・さくらのレンタルサーバーなど）",
  nginx: "nginx（VPS など）",
  netlify: "Netlify・Cloudflare Pages",
  vercel: "Vercel",
};

/** 静的なサイトで、パスごとに Workers へ送るもの（段階 2） */
const FORWARD_ANY = ["f", "r"]; // POST もある → メソッドを保つ
const FORWARD_GET = ["c", "o", "d", "w", "files"];
const FORWARD_EXACT = ["legal", "legal/commerce", "sent", "health"];

export function nginxConf(o: SiteBuildOptions & { stage: 1 | 2 }): string {
  const base = checkBase(o.apiBase);
  if (o.stage === 1) {
    return `# tsuzuri-mail 段階 1：すべて Workers へ転送する。server { … } の中（server_name・listen・証明書の設定の下）に入れる
location / {
    if ($request_method = POST) { return 307 ${base}$request_uri; }
    return 302 ${base}$request_uri;
}
`;
  }
  return `# tsuzuri-mail 段階 2：読者のページはここ、それ以外は Workers へ。server { … } の中に入れ、root をこのファイル一式を置いた場所にする
# root /var/www/tsuzuri-site;
index index.html;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "no-referrer" always;
add_header X-Frame-Options "DENY" always;

# 古いメールのワンクリック配信停止（POST）はメソッドを保って Workers へ。リンク（GET）はトークンを # の後ろに移してこのサイトのページへ
# （index.html は除く：nginx が /u/ を開くときに内部で /u/index.html を探すため）
location ~ ^/(confirm|u|p)/(?!index\\.html$)([^/]+)$ {
    if ($request_method = POST) { return 307 ${base}$request_uri; }
    return 302 /$1/#$2;
}
location ~ ^/(${FORWARD_ANY.join("|")})/ {
    if ($request_method = POST) { return 307 ${base}$request_uri; }
    return 302 ${base}$request_uri;
}
location ~ ^/(${FORWARD_GET.join("|")})/ { return 302 ${base}$request_uri; }
location ~ ^/(${FORWARD_EXACT.join("|")})/?$ { return 302 ${base}$request_uri; }
location / { try_files $uri $uri/ =404; }
`;
}

/** Netlify・Cloudflare Pages の _redirects（メソッドで分けられないので、Workers へ送るものはすべて 307） */
export function netlifyRedirects(o: SiteBuildOptions & { stage: 1 | 2 }): string {
  const base = checkBase(o.apiBase);
  if (o.stage === 1) return `# tsuzuri-mail 段階 1：すべて Workers へ（307 は POST もそのまま送る）
/*  ${base}/:splat  307
`;
  return `# tsuzuri-mail 段階 2：読者のページはここ、それ以外は Workers へ
# 古いメールのリンク（トークンがパスにある）は Workers のページへ（ワンクリック配信停止の POST も届くように 307）
/confirm/:token  ${base}/confirm/:token  307
/u/:token  ${base}/u/:token  307
/p/:token  ${base}/p/:token  307
${[...FORWARD_ANY, ...FORWARD_GET].map((p) => `/${p}/*  ${base}/${p}/:splat  307`).join("\n")}
${FORWARD_EXACT.map((p) => `/${p}  ${base}/${p}  307`).join("\n")}
`;
}

export function netlifyHeaders(): string {
  return `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
`;
}

export function vercelJson(o: SiteBuildOptions & { stage: 1 | 2 }): string {
  const base = checkBase(o.apiBase);
  const r = (source: string, destination: string) => ({ source, destination, statusCode: 307 });
  const redirects =
    o.stage === 1
      ? [r("/:path*", `${base}/:path*`)]
      : [
          ...["confirm", "u", "p"].map((p) => r(`/${p}/:token`, `${base}/${p}/:token`)),
          ...[...FORWARD_ANY, ...FORWARD_GET].map((p) => r(`/${p}/:path*`, `${base}/${p}/:path*`)),
          ...FORWARD_EXACT.map((p) => r(`/${p}`, `${base}/${p}`)),
        ];
  const headers = [
    {
      source: "/(.*)",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    },
  ];
  return `${JSON.stringify({ redirects, headers }, null, 2)}
`;
}

const README = (o: { stage: 1 | 2; target: SiteTarget; apiBase: string }) => `tsuzuri-mail：本文のリンクのサイトに置くファイル（段階 ${o.stage}・${TARGET_LABEL[o.target]}）

転送先（Workers）：${o.apiBase}

${
  o.stage === 1
    ? "置き方：このフォルダの設定ファイルを、サイトの公開フォルダ（nginx は server の設定）に置く。すべてのパスが、同じパスのまま Workers へ転送される。"
    : `置き方：このフォルダの中身を、サイトの公開フォルダにそのまま置く（nginx は root をこのフォルダにする）。
- confirm/・u/・p/ は、確認・配信停止・配信設定のページ。メールのリンクの # の後ろからトークンを読み、Workers の API を呼ぶ。
- 計測・特典・Web 版・フォーム・特商法の表記は Workers へ転送する。
- tsuzuri-mail の管理画面「公開ページとドメイン」で、本文のリンクの URL をこのサイトにし、「# の形のリンク」をオンにする。`
}

確かめること：https で開けること。POST（フォームの送信・ワンクリック配信停止）が転送先に届くこと（307 に対応していないサーバーもある）。
DNS：このサイトのドメインを、置いたサーバーに向ける（サーバーの案内どおり A / AAAA か CNAME）。送信ドメインの DKIM・MAIL FROM のレコードには触れない。
`;

/** 置くファイル一式（段階・置き場所の種類ごと） */
export function buildSite(o: SiteBuildOptions & { stage: 1 | 2; target: SiteTarget }): SiteFiles {
  const pages = o.stage === 2 ? buildReaderPages(o) : {};
  const conf: SiteFiles =
    o.target === "apache"
      ? { ".htaccess": o.stage === 1 ? stage1Htaccess(o) : stage2Htaccess(o) }
      : o.target === "nginx"
        ? { "tsuzuri-nginx.conf": nginxConf(o) }
        : o.target === "netlify"
          ? { _redirects: netlifyRedirects(o), ...(o.stage === 2 ? { _headers: netlifyHeaders() } : {}) }
          : { "vercel.json": vercelJson(o) };
  return { ...pages, ...conf, "README.txt": README(o) };
}
